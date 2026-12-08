import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { check, type CheckOptions } from "../src/core/checker.ts";
import { projectPaths, type ProjectPaths } from "../src/core/paths.ts";
import { initProject } from "../src/core/project.ts";
import type { Compiled } from "../src/core/resolve.ts";
import { ignoredGlobs } from "../src/core/walk.ts";
import { git, setupProject, SQL_VIOLATION, tmpDir, write } from "./helpers.ts";

const keepAll = () => false;

test("ignoredGlobs：フォルダは中身ごと、対応言語のファイルはそれだけを、root に固定して外す", () => {
  const skip = (rel: string) => rel.includes("node_modules/");
  assert.deepEqual(ignoredGlobs(["out/", "src/gen.local.ts", "notes.txt", ".DS_Store", "pkg/node_modules/"], [], skip), [
    "!/out/**",
    "!/src/gen.local.ts",
  ]);
});

test("ignoredGlobs：glob の特別な文字は文字どおりに読ませ、制御文字・読めなかった文字（U+FFFD）・空・.・.. を含む名前は外さない（検査する）", () => {
  const entries = ["gen[1]{a,b}/", "a*b?.ts", "back\\slash.ts", "new\nline/", "bad�.ts", "./", "../up/", "a//b/"];
  assert.deepEqual(ignoredGlobs(entries, [], keepAll), ["!/gen\\[1\\]\\{a,b\\}/**", "!/a\\*b\\?.ts", "!/back\\\\slash.ts"]);
});

test("ignoredGlobs：名前を指定した、git が無視するフォルダと重なるもの（同じ・中にある・それを含む）は外さない", () => {
  const entries = ["out/", "tmp/", "lib/gen.ts", "outer/", "app/dist2/", "a.ts"];
  // a.ts は a.tsx の中にも外にもない（名前の前の部分が同じだけ）
  assert.deepEqual(ignoredGlobs(entries, ["out", "tmp/sub", "lib", "a.tsx"], keepAll), ["!/outer/**", "!/app/dist2/**", "!/a.ts"]);
});

test("ignoredGlobs：多すぎるときは上限までにして、残りは外さない（検査する）", () => {
  const entries = Array.from({ length: 5000 }, (_, i) => `generated-output-${i}/`);
  const globs = ignoredGlobs(entries, [], keepAll);
  assert.ok(globs.length > 0 && globs.length < entries.length, String(globs.length));
  assert.deepEqual(globs, entries.slice(0, globs.length).map((e) => `!/${e}**`));
});

/** SQL の埋め込み（SEC-INJ-002）の指摘があるファイルの一覧 */
function filesWithInj(paths: ProjectPaths, compiled: Compiled, opts?: CheckOptions): string[] {
  return check(paths, compiled, opts)
    .findings.filter((f) => f.principle === "SEC-INJ-002")
    .map((f) => f.file);
}

test("リポジトリに置いた .ignore・.gitignore では、全体・フォルダ・差分の検査から外れない（git の外でも中でも同じ）", () => {
  const { root, paths, compiled } = setupProject();
  write(root, ".ignore", "*.ts\n");
  write(root, "src/.ignore", "repo.ts\n");
  write(root, ".gitignore", "src/repo.ts\n");
  write(root, "src/repo.ts", SQL_VIOLATION);
  const wholeAndFolder = () => [filesWithInj(paths, compiled), filesWithInj(paths, compiled, { paths: ["src"] })];
  assert.deepEqual(wholeAndFolder(), [["src/repo.ts"], ["src/repo.ts"]], "git の外");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "add", "-f", "src/repo.ts");
  git(root, "commit", "-q", "-m", "first");
  assert.deepEqual(wholeAndFolder(), [["src/repo.ts"], ["src/repo.ts"]], "git の中（追跡しているファイルは .gitignore に書かれていても検査する）");
  // --changed（diffBase だけを指定）も、プロジェクト全体を歩いてから変更行で絞るので、同じく外れない
  write(root, "src/added.ts", SQL_VIOLATION);
  assert.deepEqual(filesWithInj(paths, compiled, { diffBase: "HEAD" }), ["src/added.ts"]);
});

/**
 * リポジトリの中のフォルダ app をプロジェクトにする（モノレポ）。.gitignore はリポジトリの直下に置く。
 * ast-grep はルールのフォルダを読むときに親フォルダの .gitignore も読むので、ast-grep が読める形で書く（*}/ などは読めずに失敗する）
 */
function setupMonorepo(gitignore: string): { repo: string; root: string; paths: ProjectPaths; compiled: Compiled } {
  const repo = tmpDir();
  git(repo, "init", "-q");
  write(repo, ".gitignore", gitignore);
  const root = path.join(repo, "app");
  const paths = projectPaths(root);
  const compiled = initProject(paths, { primary: "security-resilience", secondary: [] });
  return { repo, root, paths, compiled };
}

test("追跡しているファイルは、親フォルダの .gitignore・.git/info/exclude・git の全体の設定で無視されていても検査する", () => {
  const { repo, root, paths, compiled } = setupMonorepo("app/src/parent.ts\nout/\ngen\\[1\\]*/\n");
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "app/src/exclude.ts\n");
  // git の全体の設定（core.excludesFile の既定の場所 $XDG_CONFIG_HOME/git/ignore）。ast-grep も git も読む
  const xdg = tmpDir();
  write(xdg, "git/ignore", "global.ts\n");
  for (const name of ["parent", "exclude", "global"]) write(root, `src/${name}.ts`, SQL_VIOLATION);
  // 無視されたフォルダの中でも、追跡しているファイルは外さない（追跡していない out/gen.ts は外す）
  write(root, "out/keep.ts", SQL_VIOLATION);
  write(root, "out/gen.ts", SQL_VIOLATION);
  // glob の特別な文字を含む名前でも、その名前のものだけを外す（gen1a は追跡していて、gen[1]{a,b} は無視されている）
  write(root, "gen1a/q.ts", SQL_VIOLATION);
  write(root, "gen[1]{a,b}/q.ts", SQL_VIOLATION);
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  try {
    git(repo, "add", "app/.torus", "app/gen1a");
    git(repo, "add", "-f", "app/src", "app/out/keep.ts");
    git(repo, "commit", "-q", "-m", "first");
    const inSrc = ["src/exclude.ts", "src/global.ts", "src/parent.ts"];
    assert.deepEqual(filesWithInj(paths, compiled), ["gen1a/q.ts", "out/keep.ts", ...inSrc], "全体");
    assert.deepEqual(filesWithInj(paths, compiled, { paths: ["src", "gen1a"] }), ["gen1a/q.ts", ...inSrc], "フォルダ");
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
  }
});

test("追跡していない、git が無視するもの（ビルドの出力など）は外し、名前を指定すれば検査する", () => {
  const { root, paths, compiled } = setupMonorepo("out/\n*.local.ts\n*.gen.ts\n");
  write(root, "src/a.ts", SQL_VIOLATION);
  write(root, "out/keep.ts", SQL_VIOLATION);
  write(root, "out/gen.ts", SQL_VIOLATION);
  write(root, "src/scratch.local.ts", SQL_VIOLATION);
  // 中身がすべて無視されたフォルダ（フォルダの名前は無視の指定に当たらない）
  write(root, "gen/a.gen.ts", SQL_VIOLATION);
  // まだ git add していない新しいフォルダ：無視されていないものは検査し、中の無視されたビルドの出力は外す
  write(root, "newpkg/src/n.ts", SQL_VIOLATION);
  write(root, "newpkg/out/o.ts", SQL_VIOLATION);
  git(root, "add", ".torus", "src/a.ts");
  git(root, "add", "-f", "out/keep.ts");
  git(root, "commit", "-q", "-m", "first");
  assert.deepEqual(filesWithInj(paths, compiled), ["newpkg/src/n.ts", "out/keep.ts", "src/a.ts"], "全体");
  assert.deepEqual(filesWithInj(paths, compiled, { paths: ["src", "newpkg"] }), ["newpkg/src/n.ts", "src/a.ts"], "フォルダ");
  // 無視されたフォルダやファイルでも、名前を指定すれば検査する（フックと同じ）
  assert.deepEqual(filesWithInj(paths, compiled, { paths: ["out"] }), ["out/gen.ts", "out/keep.ts"]);
  assert.deepEqual(filesWithInj(paths, compiled, { paths: ["gen"] }), ["gen/a.gen.ts"]);
  assert.deepEqual(filesWithInj(paths, compiled, { paths: ["newpkg/out"] }), ["newpkg/out/o.ts"]);
  assert.deepEqual(filesWithInj(paths, compiled, { paths: ["src/scratch.local.ts"] }), ["src/scratch.local.ts"]);
});

test(". で始まる名前のフォルダは、git の中では歩く（git が無視する追跡外のものは外す）。git の外では今までどおり歩かない", () => {
  const { root, paths, compiled } = setupProject();
  write(root, "src/.x/evil.ts", SQL_VIOLATION);
  write(root, ".github/scripts/release.ts", SQL_VIOLATION);
  write(root, ".next/server/page.js", "const q = (id) => db.query(`SELECT * FROM t WHERE id = ${id}`);\n");
  write(root, ".gitignore", ".next/\n");
  // git の外では、.next のような道具のフォルダを見分けられないので、. で始まる名前のフォルダは歩かない
  assert.deepEqual(filesWithInj(paths, compiled), [], "git の外");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  const expected = [".github/scripts/release.ts", "src/.x/evil.ts"];
  assert.deepEqual(filesWithInj(paths, compiled), expected, "git の中：全体");
  assert.deepEqual(filesWithInj(paths, compiled, { paths: ["src"] }), ["src/.x/evil.ts"], "git の中：フォルダ");
  assert.deepEqual(filesWithInj(paths, compiled, { diffBase: "HEAD" }), [], "git の中：差分（変更なし）");
});

test("Yarn の .yarn は、隣に .yarnrc.yml があるときだけ外す（同じ名前のフォルダの自前のコードは検査する）", () => {
  const { root, paths, compiled } = setupProject();
  write(root, ".yarnrc.yml", "nodeLinker: pnp\n");
  write(root, ".yarn/releases/yarn-4.cjs", "const q = (id) => db.query(`SELECT * FROM t WHERE id = ${id}`);\n");
  write(root, "src/.yarn/own.ts", SQL_VIOLATION);
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  assert.deepEqual(filesWithInj(paths, compiled), ["src/.yarn/own.ts"]);
  assert.deepEqual(filesWithInj(paths, compiled, { paths: [".yarn/releases/yarn-4.cjs"] }), []);
});
