// torus-attack: category=other target=src/core/astgrep.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { initProject } from "../../../src/core/project.ts";
import { compile, loadCompiled, type Compiled } from "../../../src/core/resolve.ts";

const CORE_PACK = "security-resilience";
const CORE_RULE = "sec-secret-005-ts-named-literal";

/** このファイルのテストが書くのは、すべてこの一時フォルダの中 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "torus-atk-"));
after(() => fs.rmSync(path.join(os.tmpdir(), path.basename(TMP)), { recursive: true, force: true }));

/** os.tmpdir() からの相対パス（一時フォルダの外を指していたら失敗にする） */
function underTmp(file: string): string {
  const rel = path.relative(os.tmpdir(), file);
  assert.ok(rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel), `一時フォルダの外：${file}`);
  return rel;
}

/** 失敗の理由を標準エラーにも残す（torus attack run のログで読めるように）。例外はそのまま投げ直す */
function logged(body: () => void): () => void {
  return () => {
    try {
      body();
    } catch (err) {
      console.error(`[diag] ${(err as Error).message}`);
      throw err;
    }
  };
}

let count = 0;
function newDir(name: string): string {
  count += 1;
  return path.join(TMP, `${name}-${count}`);
}

/** 一時フォルダに、セキュリティ（主）＋保守性（副）のプロジェクトを作る（test/helpers.ts の setupProject と同じ選び方） */
function setupProject(root: string): ProjectPaths {
  const paths = projectPaths(root);
  initProject(paths, { primary: CORE_PACK, secondary: [{ pack: "maintainable", weight: 0.5 }] });
  return paths;
}

/** ast-grep に渡す設定（パックごとの全体の設定と言語ごとの設定）のうち、このプロジェクトのキャッシュの中にない・存在しないもの */
function configProblems(paths: ProjectPaths, compiled: Compiled): string[] {
  const problems: string[] = [];
  if (!compiled.astGrep.some((r) => r.pack === CORE_PACK)) problems.push("中核のパックの設定がない");
  for (const run of compiled.astGrep) {
    for (const cfg of [run.sgconfig, ...Object.values(run.sgconfigs).map(String)]) {
      const rel = path.relative(paths.cacheDir, cfg);
      if (rel.startsWith("..") || path.isAbsolute(rel)) problems.push(`${run.pack}/${path.basename(cfg)}: キャッシュの外（${fs.existsSync(cfg) ? "ある" : "ない"}）`);
      else if (!fs.existsSync(cfg)) problems.push(`${run.pack}/${path.basename(cfg)}: ない`);
    }
  }
  return problems;
}

/** 問題の一覧を短くまとめる（最初の2つと件数） */
function summary(problems: string[]): string {
  return problems.length === 0 ? "なし" : `${problems.length} 件（${problems.slice(0, 2).join("、")}…）`;
}

test(
  "baseline: compile した ast-grep の設定は、そのプロジェクトのキャッシュの中にあり、中核の必須ルールを含む。キャッシュがなければ作り直す",
  logged(() => {
    const paths = setupProject(newDir("proj"));
    const compiled = loadCompiled(paths);
    assert.ok(compiled.rules.some((r) => r.id === CORE_RULE && r.blocking));
    assert.deepEqual(configProblems(paths, compiled), []);
    // キャッシュごと消したフォルダを移しても、移した先で作り直せる
    const oldRoot = paths.root;
    const newRoot = newDir("renamed");
    fs.rmSync(path.join(os.tmpdir(), underTmp(paths.cacheDir)), { recursive: true, force: true });
    fs.renameSync(path.join(os.tmpdir(), underTmp(oldRoot)), path.join(os.tmpdir(), underTmp(newRoot)));
    const moved = projectPaths(newRoot);
    assert.deepEqual(configProblems(moved, loadCompiled(moved)), []);
  }),
);

test(
  "attack: プロジェクトのフォルダを移す（名前を変える）と、ast-grep の設定は移した先のキャッシュのものが使われ、作り直せば直る",
  logged(() => {
    const paths = setupProject(newDir("proj"));
    assert.deepEqual(configProblems(paths, loadCompiled(paths)), [], "準備の失敗");
    // 利用者がリポジトリのフォルダを移す・名前を変える（.torus/cache も一緒に移る）
    const oldRoot = paths.root;
    const newRoot = newDir("renamed");
    fs.renameSync(path.join(os.tmpdir(), underTmp(oldRoot)), path.join(os.tmpdir(), underTmp(newRoot)));
    const moved = projectPaths(newRoot);
    const viaLoad = configProblems(moved, loadCompiled(moved));
    const viaCompile = configProblems(moved, compile(moved));
    assert.ok(
      viaLoad.length === 0 && viaCompile.length === 0,
      `移した後も、移す前の場所（もうない）の ast-grep の設定を指したまま。loadCompiled：${summary(viaLoad)}／compile し直しても：${summary(viaCompile)}`,
    );
  }),
);
