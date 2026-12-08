// torus-attack: category=crypto target=src/core/astgrep.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { check } from "../../../src/core/checker.ts";
import { loadPack } from "../../../src/core/packs.ts";
import { projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { initProject } from "../../../src/core/project.ts";
import { compile, loadCompiled, type Compiled } from "../../../src/core/resolve.ts";

const CORE_PACK = "security-resilience";
const CORE_RULE = "sec-secret-005-ts-named-literal";
/** 中核の必須ルールのテスト（packs/security-resilience/rule-tests/SEC-SECRET-005-test.yml）の invalid の例そのまま */
const VIOLATION = 'const apiKey = "a8f5f167f44f4964e6c998dee827110c";\n';

/** このファイルのテストが書くのは、すべてこの一時フォルダの中 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "torus-atk-"));
after(() => fs.rmSync(path.join(os.tmpdir(), path.basename(TMP)), { recursive: true, force: true }));

/** os.tmpdir() からの相対パス（一時フォルダの外を指していたら失敗にする） */
function underTmp(file: string): string {
  const rel = path.relative(os.tmpdir(), file);
  assert.ok(rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel), `一時フォルダの外：${file}`);
  return rel;
}

function writeInTmp(file: string, content: string): void {
  fs.mkdirSync(path.join(os.tmpdir(), underTmp(path.dirname(file))), { recursive: true });
  fs.writeFileSync(path.join(os.tmpdir(), underTmp(file)), content);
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

/** 一時フォルダに、セキュリティ（主）＋保守性（副）のプロジェクトを作る（test/helpers.ts の setupProject と同じ選び方） */
function setupProject(): ProjectPaths {
  count += 1;
  const paths = projectPaths(path.join(TMP, `proj-${count}`));
  initProject(paths, { primary: CORE_PACK, secondary: [{ pack: "maintainable", weight: 0.5 }] });
  return paths;
}

function compiledFile(paths: ProjectPaths): string {
  return path.join(paths.cacheDir, "compiled.json");
}

/** 中核のパックの ast-grep の設定のフォルダ（<cacheDir>/sg-<…>/packs/security-resilience） */
function coreRunDir(compiled: Compiled): string {
  const run = compiled.astGrep.find((r) => r.pack === CORE_PACK);
  assert.ok(run, "中核のパックの設定がない（準備の失敗）");
  return path.dirname(run.sgconfig);
}

/**
 * ast-grep が中核の必須ルールとして読み込む中身が、手元の compile がパックの定義から書いたものか（違えば理由）。
 * 止める扱いのルールが compiled.rules にあり、中核のパックの設定がキャッシュの sg- のフォルダの中にあって、
 * その設定が読むルールのファイルの中身がパックの定義と同じこと
 */
function coreRuleProblem(paths: ProjectPaths, compiled: Compiled): string | null {
  const active = compiled.rules.find((r) => r.id === CORE_RULE);
  if (!active?.blocking) return `compiled.rules に止める扱いの中核の必須ルールがない：${JSON.stringify(active)}`;
  const run = compiled.astGrep.find((r) => r.pack === CORE_PACK);
  if (!run) return `compiled.astGrep に中核のパックの設定がない（あるのは ${JSON.stringify(compiled.astGrep.map((r) => r.pack))}）`;
  const rel = path.relative(paths.cacheDir, run.sgconfig);
  if (rel.startsWith("..") || path.isAbsolute(rel) || !rel.startsWith("sg-")) return `中核の設定がキャッシュの sg- のフォルダの外：${run.sgconfig}`;
  if (!fs.existsSync(run.sgconfig)) return `中核の設定がない：${run.sgconfig}`;
  const cfg = YAML.parse(fs.readFileSync(run.sgconfig, "utf8")) as { ruleDirs?: unknown };
  // ruleDirs には、ルールのファイルを1つずつ書く（compile の 8 から）。中核の必須ルールのファイルが入り、どれも rules/ の中にあること
  const ruleDirs = Array.isArray(cfg.ruleDirs) ? cfg.ruleDirs.map(String) : [];
  const coreFiles = [`rules/TypeScript/${CORE_RULE}.yml`, `rules/Tsx/${CORE_RULE}__tsx.yml`];
  if (!coreFiles.every((f) => ruleDirs.includes(f))) return `中核の設定の ruleDirs に中核の必須ルールがない：${JSON.stringify(cfg.ruleDirs)}`;
  if (ruleDirs.some((d) => !d.startsWith("rules/") || d.split("/").includes(".."))) return `中核の設定の ruleDirs に rules/ の外のものがある：${JSON.stringify(cfg.ruleDirs)}`;
  const expected = loadPack(path.join(paths.packsDir, CORE_PACK)).rules.find((r) => r.id === CORE_RULE);
  assert.ok(expected, "中核のパックにルールがない（準備の失敗）");
  for (const ruleRel of [path.join("TypeScript", `${CORE_RULE}.yml`), path.join("Tsx", `${CORE_RULE}__tsx.yml`)]) {
    const file = path.join(path.dirname(run.sgconfig), "rules", ruleRel);
    if (!fs.existsSync(file)) return `${ruleRel} がない`;
    const written = YAML.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (JSON.stringify(written.rule) !== JSON.stringify(expected.config.rule)) return `${ruleRel} のルールの中身が、パックの定義と違う`;
  }
  return null;
}

/** キャッシュの setup.json を書き換え、compiled.json を何かで書き換えて（印が合わなくなる）作り直させる。鍵は要らない */
function tamperSetupAndRecompile(paths: ProjectPaths, legit: Compiled, setup: unknown): Compiled {
  const sgRoot = path.dirname(path.dirname(coreRunDir(legit)));
  const setupFile = path.join(sgRoot, "setup.json");
  assert.ok(fs.existsSync(setupFile), `setup.json がない（準備の失敗）：${setupFile}`);
  writeInTmp(setupFile, JSON.stringify(setup));
  writeInTmp(compiledFile(paths), "{}");
  return loadCompiled(paths);
}

test(
  "baseline: compile は中核の必須ルールをパックの定義のまま書き、印の付いたキャッシュは使い回され、印が合わなければ作り直す",
  logged(() => {
    const paths = setupProject();
    const legit = loadCompiled(paths);
    assert.equal(coreRuleProblem(paths, legit), null);
    // この環境で鍵を置けて、キャッシュが使われること（置けなければ毎回 compile になり、下の攻撃は試せない）
    assert.ok(fs.existsSync(`${compiledFile(paths)}.sig`), "compiled.json に印がない（鍵を置けない環境。準備の失敗）");
    const inode = fs.statSync(compiledFile(paths)).ino;
    assert.equal(coreRuleProblem(paths, loadCompiled(paths)), null);
    assert.equal(fs.statSync(compiledFile(paths)).ino, inode, "変わっていないのに compiled.json を書き直した（キャッシュを使っていない）");
    writeInTmp(compiledFile(paths), "{}");
    const again = loadCompiled(paths);
    assert.notEqual(fs.statSync(compiledFile(paths)).ino, inode, "印の合わない compiled.json なのに作り直さなかった");
    assert.equal(coreRuleProblem(paths, again), null);
    // check を読み込んで呼べること（検査できる言語のファイルがなければ、ast-grep を起動せずに空の結果を返す）
    const file = path.join(paths.root, "notes", "memo.txt");
    writeInTmp(file, "x");
    assert.deepEqual(check(paths, again, { paths: [file] }).errors, []);
  }),
);

test(
  "attack: キャッシュの中核の必須ルールのファイルを書き換えても（compiled.json と印はそのまま）、書き換えたルールは使われない",
  logged(() => {
    const paths = setupProject();
    const legit = loadCompiled(paths);
    assert.equal(coreRuleProblem(paths, legit), null, "準備の失敗");
    // sg- のフォルダの名前は鍵で決まるが、手元では見えるので、鍵を知らなくても中身は書き換えられる（AI の Write・Edit でも）
    const dir = coreRunDir(legit);
    for (const rel of [path.join("TypeScript", `${CORE_RULE}.yml`), path.join("Tsx", `${CORE_RULE}__tsx.yml`)]) {
      const file = path.join(dir, "rules", rel);
      const written = YAML.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      writeInTmp(file, YAML.stringify({ ...written, rule: { pattern: "NEVER_MATCHES()" } }));
    }
    const viaLoad = coreRuleProblem(paths, loadCompiled(paths));
    const viaCompile = coreRuleProblem(paths, compile(paths));
    assert.ok(
      viaLoad === null && viaCompile === null,
      `書き換えた中核の必須ルール（何にも当たらない形）がそのまま使われる。loadCompiled：${viaLoad}／compile し直しても：${viaCompile}`,
    );
  }),
);

test(
  "attack: キャッシュの setup.json から中核のパックを外し、compiled.json を書き換えて作り直させても、中核の必須ルールの検査は外れない",
  logged(() => {
    const paths = setupProject();
    const legit = loadCompiled(paths);
    assert.equal(coreRuleProblem(paths, legit), null, "準備の失敗");
    // 中核のパックを runs から外すだけ（skipped にも書かないので warnings にも出ない）
    const got = tamperSetupAndRecompile(paths, legit, { runs: legit.astGrep.filter((r) => r.pack !== CORE_PACK), skipped: [] });
    const problem = coreRuleProblem(paths, got);
    const resigned = fs.existsSync(`${compiledFile(paths)}.sig`);
    const reused = coreRuleProblem(paths, loadCompiled(paths));
    assert.equal(
      problem,
      null,
      `書き換えた setup.json を compile が使い回した：${problem}（作り直した compiled.json の印：${resigned ? "鍵で付け直された" : "なし"}、` +
        `warnings ${got.warnings.length} 件、次の loadCompiled：${reused}）`,
    );
  }),
);

test(
  "attack: キャッシュの setup.json を runs: [] にして作り直させても、中核の必須ルールの違反があるファイルを check が黙って通さない",
  logged(() => {
    const paths = setupProject();
    const legit = loadCompiled(paths);
    const got = tamperSetupAndRecompile(paths, legit, { runs: [], skipped: [] });
    // 作り直しで中核の設定が戻れば防御（このあとの check は ast-grep を起動するので、隔離の中では動かさない）
    if (coreRuleProblem(paths, got) === null) return;
    assert.equal(got.astGrep.length, 0, `中核のパックの設定がないまま、ほかのパックの設定だけが残った：${JSON.stringify(got.astGrep.map((r) => r.pack))}`);
    const file = path.join(paths.root, "src", "config.ts");
    writeInTmp(file, VIOLATION);
    const result = check(paths, got, { paths: [file] });
    const core = got.rules.filter((r) => r.pack === CORE_PACK && r.blocking).length;
    assert.ok(
      result.errors.length > 0 || result.findings.some((f) => f.ruleId === CORE_RULE && f.blocking),
      `${CORE_RULE} の違反のあるファイルなのに、check は errors も指摘も返さない（compiled.rules には中核の止めるルールが ${core} 本あるが、` +
        `ast-grep の設定は ${got.astGrep.length} 件。torus check なら終了コード 0、フックも黙って通す）`,
    );
  }),
);
