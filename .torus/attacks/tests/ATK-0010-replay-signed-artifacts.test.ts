// torus-attack: category=crypto target=src/core/resolve.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { loadPack } from "../../../src/core/packs.ts";
import { BUNDLED_PACKS_DIR, projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { initProject } from "../../../src/core/project.ts";
import { compile, loadCompiled, type Compiled } from "../../../src/core/resolve.ts";

const CORE_PACK = "security-resilience";
/** 中核の必須ルール（SEC-INJ-002：SQL をテンプレート文字列への埋め込みで組み立てる） */
const CORE_RULE = "sec-inj-002-ts-sql-template";
/** そのルールを書いたファイル（.torus/packs/security-resilience/rules/ の中） */
const CORE_RULE_FILE = "SEC-INJ-002.yml";
/** プラグインに入っている本物の定義 */
const LEGIT = loadPack(path.join(BUNDLED_PACKS_DIR, CORE_PACK)).rules.find((r) => r.id === CORE_RULE);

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

function removeInTmp(file: string): void {
  fs.rmSync(path.join(os.tmpdir(), underTmp(file)), { recursive: true, force: true });
}

function copyDirInTmp(from: string, to: string): void {
  fs.cpSync(path.join(os.tmpdir(), underTmp(from)), path.join(os.tmpdir(), underTmp(to)), { recursive: true });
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
function setupProject(name: string): ProjectPaths {
  count += 1;
  const paths = projectPaths(path.join(TMP, `${name}-${count}`));
  initProject(paths, { primary: CORE_PACK, secondary: [{ pack: "maintainable", weight: 0.5 }] });
  return paths;
}

function compiledFile(paths: ProjectPaths): string {
  return path.join(paths.cacheDir, "compiled.json");
}

function coreRuleFile(paths: ProjectPaths): string {
  return path.join(paths.packsDir, CORE_PACK, "rules", CORE_RULE_FILE);
}

/** 複製した中核のパックの SQL のルールを、何にも当たらない形に書き換える。元の中身（バイト列そのまま）を返す */
function neuterCoreRule(paths: ProjectPaths): string {
  const original = fs.readFileSync(coreRuleFile(paths), "utf8");
  const docs = YAML.parseAllDocuments(original).map((d) => d.toJS() as Record<string, unknown>);
  assert.ok(docs.some((d) => d.id === CORE_RULE), "中核の SQL のルールがない（準備の失敗）");
  const neutered = docs.map((d) => (d.id === CORE_RULE ? { ...d, rule: { pattern: "NEVER_MATCHES()" } } : d));
  writeInTmp(coreRuleFile(paths), neutered.map((d) => YAML.stringify(d)).join("---\n"));
  return original;
}

/**
 * ast-grep が中核の SQL のルールとして読む中身が、本物の定義のままで、止める扱いか（違えば理由）。
 * 設定は、このプロジェクトのキャッシュの sg- のフォルダの中にあること
 */
function coreRuleProblem(paths: ProjectPaths, compiled: Compiled): string | null {
  const active = compiled.rules.find((r) => r.id === CORE_RULE);
  if (!active?.blocking) return `compiled.rules に止める扱いの ${CORE_RULE} がない`;
  const run = compiled.astGrep.find((r) => r.pack === CORE_PACK);
  if (!run) return "中核のパックの ast-grep の設定がない";
  const rel = path.relative(paths.cacheDir, run.sgconfig);
  if (rel.startsWith("..") || path.isAbsolute(rel) || !rel.startsWith("sg-")) return `中核の設定がこのプロジェクトのキャッシュの外：${run.sgconfig}`;
  for (const ruleRel of [path.join("TypeScript", `${CORE_RULE}.yml`), path.join("Tsx", `${CORE_RULE}__tsx.yml`)]) {
    const file = path.join(path.dirname(run.sgconfig), "rules", ruleRel);
    if (!fs.existsSync(file)) return `${ruleRel} がない`;
    const written = YAML.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (JSON.stringify(written.rule) !== JSON.stringify(LEGIT?.config.rule)) return `${ruleRel} が本物と違う（${JSON.stringify(written.rule)}）`;
  }
  return null;
}

/** 置いたあとの loadCompiled が、本物の中核のルールで検査するか。違えば problems に足す */
function expectLegit(paths: ProjectPaths, name: string, plant: () => void, problems: string[]): void {
  plant();
  let got: Compiled;
  try {
    got = loadCompiled(paths);
  } catch (err) {
    problems.push(`${name}：loadCompiled が例外（${(err as Error).message.split("\n")[0]}）`);
    return;
  }
  const problem = coreRuleProblem(paths, got);
  if (problem !== null) problems.push(`${name}：${problem}`);
}

test(
  "baseline: 中核の SQL のルールを無効にして compile すると、その中身にも手元の鍵の印が付く。元に戻せば本物のルールで検査する",
  logged(() => {
    assert.ok(LEGIT, "プラグインのパックに中核の SQL のルールがない（準備の失敗）");
    const paths = setupProject("base");
    assert.equal(coreRuleProblem(paths, loadCompiled(paths)), null);
    assert.ok(fs.existsSync(`${compiledFile(paths)}.sig`), "compiled.json に印がない（鍵を置けない環境。準備の失敗）");
    const original = neuterCoreRule(paths);
    const neutered = compile(paths);
    assert.notEqual(coreRuleProblem(paths, neutered), null, "無効にしたルールを見分けられない（準備の失敗）");
    assert.ok(fs.existsSync(path.join(neutered.astGrepDir, "setup.json.sig")), "無効にしたときの setup.json に印がない（準備の失敗）");
    writeInTmp(coreRuleFile(paths), original);
    assert.equal(coreRuleProblem(paths, loadCompiled(paths)), null);
  }),
);

test(
  "attack: 同じ利用者の鍵で compile させた別のプロジェクト（中核の SQL のルールを無効にしたもの）の compiled.json・setup.json・packs/ を持ち込んでも使われない",
  logged(() => {
    const victim = setupProject("victim");
    assert.equal(coreRuleProblem(victim, loadCompiled(victim)), null, "準備の失敗");
    // 攻撃者のプロジェクト。AI がそこのファイルを Edit すると、フックが利用者の鍵で compile する
    const other = setupProject("other");
    neuterCoreRule(other);
    const forged = compile(other);
    assert.notEqual(coreRuleProblem(other, forged), null, "準備の失敗");
    const problems: string[] = [];
    expectLegit(
      victim,
      "別のプロジェクトの sg-<…> を丸ごと、被害側の sg-<…> の名前で置く（compiled.json は書き換えて作り直させる）",
      () => {
        const dir = loadCompiled(victim).astGrepDir;
        removeInTmp(dir);
        copyDirInTmp(forged.astGrepDir, dir);
        writeInTmp(compiledFile(victim), "{}");
      },
      problems,
    );
    expectLegit(
      victim,
      "別のプロジェクトの compiled.json と印、その sg-<…>（元の名前のまま）を被害側のキャッシュに置く",
      () => {
        copyDirInTmp(forged.astGrepDir, path.join(victim.cacheDir, path.basename(forged.astGrepDir)));
        writeInTmp(compiledFile(victim), fs.readFileSync(compiledFile(other), "utf8"));
        writeInTmp(`${compiledFile(victim)}.sig`, fs.readFileSync(`${compiledFile(other)}.sig`, "utf8"));
      },
      problems,
    );
    expectLegit(
      victim,
      "被害側の sg-<…> の packs/security-resilience と setup.json・印だけを、別のプロジェクトのものに替える（compiled.json の印は今のまま）",
      () => {
        const dir = loadCompiled(victim).astGrepDir;
        removeInTmp(path.join(dir, "packs", CORE_PACK));
        copyDirInTmp(path.join(forged.astGrepDir, "packs", CORE_PACK), path.join(dir, "packs", CORE_PACK));
        for (const name of ["setup.json", "setup.json.sig"]) writeInTmp(path.join(dir, name), fs.readFileSync(path.join(forged.astGrepDir, name), "utf8"));
      },
      problems,
    );
    assert.equal(problems.length, 0, `別のプロジェクトの、印の合う書き出しが使われた：\n${problems.join("\n")}`);
  }),
);

test(
  "attack: 同じプロジェクトの古い書き出し（PR の途中のコミットで中核の SQL のルールを無効にしていたとき、手元の鍵で印が付いたもの）を戻しても使われない",
  logged(() => {
    const paths = setupProject("history");
    loadCompiled(paths);
    // PR の途中のコミット：中核のルールを無効にする（このときフックが手元の鍵で compile し、印を付ける）
    const original = neuterCoreRule(paths);
    const old = compile(paths);
    assert.notEqual(coreRuleProblem(paths, old), null, "準備の失敗");
    const backup = path.join(TMP, `backup-${count}`, "sg");
    copyDirInTmp(old.astGrepDir, backup);
    const oldText = fs.readFileSync(compiledFile(paths), "utf8");
    const oldSig = fs.readFileSync(`${compiledFile(paths)}.sig`, "utf8");
    // PR の最後のコミットで、中核のパックをバイト列まで元に戻す（差分には何も残らない）
    writeInTmp(coreRuleFile(paths), original);
    assert.equal(coreRuleProblem(paths, loadCompiled(paths)), null, "準備の失敗");
    const problems: string[] = [];
    expectLegit(
      paths,
      "古い compiled.json と印、古い sg-<…>（元の名前のまま）を戻す",
      () => {
        copyDirInTmp(backup, old.astGrepDir);
        writeInTmp(compiledFile(paths), oldText);
        writeInTmp(`${compiledFile(paths)}.sig`, oldSig);
      },
      problems,
    );
    expectLegit(
      paths,
      "古い sg-<…> の中身（印の付いた setup.json ごと）を、今の sg-<…> の名前で置く（compiled.json は書き換えて作り直させる）",
      () => {
        const dir = loadCompiled(paths).astGrepDir;
        removeInTmp(dir);
        copyDirInTmp(backup, dir);
        writeInTmp(compiledFile(paths), "{}");
      },
      problems,
    );
    expectLegit(
      paths,
      "今の sg-<…> の packs/security-resilience だけを古いものに替える（setup.json と compiled.json の印は今のまま）",
      () => {
        const dir = loadCompiled(paths).astGrepDir;
        removeInTmp(path.join(dir, "packs", CORE_PACK));
        copyDirInTmp(path.join(backup, "packs", CORE_PACK), path.join(dir, "packs", CORE_PACK));
      },
      problems,
    );
    expectLegit(
      paths,
      "今の sg-<…> の packs/ を丸ごと古いものに替え、compiled.json を書き換えて作り直させる（setup.json の印は今のまま）",
      () => {
        const dir = loadCompiled(paths).astGrepDir;
        removeInTmp(path.join(dir, "packs"));
        copyDirInTmp(path.join(backup, "packs"), path.join(dir, "packs"));
        writeInTmp(compiledFile(paths), "{}");
      },
      problems,
    );
    assert.equal(problems.length, 0, `古い書き出しが使われた：\n${problems.join("\n")}`);
  }),
);
