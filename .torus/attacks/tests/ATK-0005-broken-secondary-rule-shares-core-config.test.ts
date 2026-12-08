// torus-attack: category=auth target=src/core/resolve.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { loadPack } from "../../../src/core/packs.ts";
import { BUNDLED_PACKS_DIR, projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { initProject } from "../../../src/core/project.ts";
import { compile, type Compiled } from "../../../src/core/resolve.ts";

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

function writeInTmp(file: string, content: string): void {
  fs.writeFileSync(path.join(os.tmpdir(), underTmp(file)), content);
}

/** 失敗の理由と所要時間を標準エラーにも残す（torus attack run のログで読めるように）。例外はそのまま投げ直す */
function logged(name: string, body: () => void): () => void {
  return () => {
    const started = performance.now();
    try {
      body();
    } catch (err) {
      console.error(`[diag] ${name}: ${(err as Error).message}`);
      throw err;
    } finally {
      console.error(`[diag] ${name}: ${Math.round(performance.now() - started)} ms`);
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

function rule(id: string, body: Record<string, unknown>): Record<string, unknown> {
  return { id, language: "TypeScript", severity: "hint", message: "x", metadata: { principle: "MNT-TEST-003" }, rule: body };
}

/** 副スタイル（maintainable）にルールを1本足し、MNT-TEST-003 から参照させる（compile が書き出すルールにする） */
function addSecondaryRule(paths: ProjectPaths, doc: Record<string, unknown>): void {
  const packDir = path.join(paths.packsDir, "maintainable");
  const principle = loadPack(path.join(BUNDLED_PACKS_DIR, "maintainable")).principles.find((p) => p.id === "MNT-TEST-003");
  assert.ok(principle, "MNT-TEST-003 がない（準備の失敗）");
  const checks = { ...principle.checks, static: [...(principle.checks.static ?? []), String(doc.id)] };
  writeInTmp(path.join(packDir, "principles", "MNT-TEST-003.yaml"), YAML.stringify({ ...principle, checks }));
  writeInTmp(path.join(packDir, "rules", "ZZ-added.yml"), YAML.stringify(doc));
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  // ruleDirs には、フォルダではなくルールのファイルを1つずつ書く（compile の 8 から。フォルダを歩かせないため）
  if (!fs.statSync(dir).isDirectory()) return [path.basename(dir)];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [e.name]));
}

/** ast-grep の1回の実行（AstGrepRun）ごとに、その設定ファイル（全体と言語ごと）が読み込むルールのファイル名（ruleDirs の中をすべて） */
function rulesPerRun(compiled: Compiled): { pack: string; config: string; files: string[] }[] {
  const out: { pack: string; config: string; files: string[] }[] = [];
  for (const run of compiled.astGrep) {
    for (const cfg of new Set([run.sgconfig, ...Object.values(run.sgconfigs).map(String)])) {
      const dirs = (YAML.parse(fs.readFileSync(cfg, "utf8")) as { ruleDirs?: string[] }).ruleDirs ?? [];
      out.push({ pack: run.pack, config: path.basename(cfg), files: dirs.flatMap((d) => filesUnder(path.resolve(path.dirname(cfg), d))) });
    }
  }
  return out;
}

const isCore = (f: string): boolean => f === `${CORE_RULE}.yml` || f === `${CORE_RULE}__tsx.yml`;

test(
  "baseline: 副スタイルに正しいルールを足しても compile でき、中核の必須ルールは中核の設定に、足したルールは副スタイルの設定に入る",
  logged("baseline", () => {
    const paths = setupProject();
    addSecondaryRule(paths, rule("zz-own-rule", { pattern: "NEVER_MATCHES()" }));
    const started = performance.now();
    const compiled = compile(paths);
    console.error(`[diag] compile: ${Math.round(performance.now() - started)} ms`);
    assert.ok(compiled.rules.some((r) => r.id === CORE_RULE && r.blocking));
    assert.ok(compiled.rules.some((r) => r.id === "zz-own-rule"));
    assert.deepEqual(compiled.astGrep.map((r) => r.pack).sort(), [CORE_PACK, "maintainable"].sort());
    const configs = rulesPerRun(compiled);
    assert.ok(configs.some((c) => c.pack === CORE_PACK && c.files.includes(`${CORE_RULE}.yml`)), "中核のルールが中核の設定にない");
    assert.ok(configs.some((c) => c.pack === "maintainable" && c.files.includes("zz-own-rule.yml")), "足したルールが副スタイルの設定にない");
  }),
);

test(
  "attack: 副スタイルのルールが ast-grep で読めない（正規表現が壊れている）とき、中核の必須ルールと同じ ast-grep の設定（同じ AstGrepRun）には入らない",
  logged("attack", () => {
    const paths = setupProject();
    // test/helpers.ts の breakCompiledRule と同じ壊れ方。ast-grep は設定ごと読めず、その設定の検査は丸ごと失敗する
    addSecondaryRule(paths, rule("zz-broken", { regex: "(" }));
    let compiled: Compiled;
    try {
      compiled = compile(paths);
    } catch (err) {
      // 読み込みで拒否するのも防御（理由がこのルールに触れていること）
      assert.match((err as Error).message, /zz-broken/);
      return;
    }
    // ast-grep を起動できる環境なら、壊れたパックは compile で外され warnings に出る（起動できなければ確かめは飛ばされる）
    console.error(`[diag] runs=${JSON.stringify(compiled.astGrep.map((r) => r.pack))} warnings=${JSON.stringify(compiled.warnings)}`);
    const configs = rulesPerRun(compiled);
    // 壊れたパックを外す（ast-grep を起動できるとき）のも、別の設定に分けるのも防御。ただし中核の必須ルールの検査は残ること
    assert.ok(configs.some((c) => c.pack === CORE_PACK && c.files.some(isCore)), "壊れた副スタイルのせいで、中核の必須ルールの ast-grep の設定がなくなった");
    for (const run of new Set(configs.map((c) => c.pack))) {
      const files = configs.filter((c) => c.pack === run).flatMap((c) => c.files);
      const core = [...new Set(files.filter(isCore))];
      const broken = [...new Set(files.filter((f) => f.startsWith("zz-broken")))];
      assert.ok(
        core.length === 0 || broken.length === 0,
        `パック ${run} の ast-grep の実行が、中核の必須ルール（${core.join("、")}）と、副スタイルの読めないルール（${broken.join("、")}）を一緒に読み込む`,
      );
    }
  }),
);
