// torus-attack: category=auth target=src/core/astgrep.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { copyPack, loadPack } from "../../../src/core/packs.ts";
import { BUNDLED_PACKS_DIR, projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { readProfile } from "../../../src/core/profile.ts";
import { initProject } from "../../../src/core/project.ts";
import { compile, type Compiled } from "../../../src/core/resolve.ts";

const CORE_PACK = "security-resilience";
const CORE_RULE = "sec-secret-005-ts-named-literal";
/** compile がパックや設定の確かめで拒否したときの文（これ以外の失敗は、準備の失敗として落とす） */
const REJECTED = /pack\.yaml の id|は使えません|ありません|重複|両方にあります|シンボリックリンク/;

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
function newDir(name: string): string {
  count += 1;
  return path.join(TMP, `${name}-${count}`);
}

let template: string | null = null;

/**
 * 一時フォルダに、セキュリティ（主）＋保守性（副）のプロジェクトを作る（test/helpers.ts の setupProject と同じ選び方）。
 * init は1回だけにし（制限時間に収めるため）、2つ目からは init したプロジェクトをキャッシュ（.torus/cache）を除いて複製する
 */
function setupProject(): ProjectPaths {
  if (template === null) {
    template = newDir("template");
    initProject(projectPaths(template), { primary: CORE_PACK, secondary: [{ pack: "maintainable", weight: 0.5 }] });
  }
  const root = newDir("proj");
  const excluded = projectPaths(template).cacheDir;
  fs.cpSync(path.join(os.tmpdir(), underTmp(template)), path.join(os.tmpdir(), underTmp(root)), {
    recursive: true,
    filter: (src) => src !== excluded && !src.startsWith(`${excluded}${path.sep}`),
  });
  return projectPaths(root);
}

/** profile.yaml を、利用者や PR が手で書いたのと同じく、そのまま書き換える */
function editProfile(paths: ProjectPaths, change: Record<string, unknown>): void {
  writeInTmp(paths.profile, YAML.stringify({ ...readProfile(paths.profile), ...change }));
}

function filesUnder(dir: string, prefix = ""): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]));
}

const inside = (dir: string, file: string): boolean => {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/**
 * パックごとの ast-grep の設定が混ざっていないか（問題を返す）。
 * - 各パックの設定は <cacheDir>/sg-<…>/packs/<パック ID>/ にあり、フォルダはパックごとに別
 * - 各設定（全体と言語ごと）が読むルールのフォルダは、そのパックのフォルダの中だけ
 * - 各パックのフォルダのルールのファイルは、compiled.rules でそのパックのものとされたルール（と Tsx 用の複製）とちょうど同じ
 *   （macOS などでは rules/typescript と rules/TypeScript が同じフォルダになるので、大文字小文字は区別せずに比べる）
 * - 中核の必須ルールは、中核のパックの設定にあり、止める扱い
 */
function isolationProblems(paths: ProjectPaths, compiled: Compiled): string[] {
  const problems: string[] = [];
  const core = compiled.rules.find((r) => r.id === CORE_RULE);
  if (!core?.blocking || core.pack !== CORE_PACK) problems.push(`中核の必須ルール：${JSON.stringify(core)}`);
  const dirs = new Set<string>();
  const roots = new Set<string>();
  for (const run of compiled.astGrep) {
    const dir = path.dirname(run.sgconfig);
    const root = path.dirname(path.dirname(dir));
    roots.add(root);
    if (path.dirname(root) !== paths.cacheDir || !path.basename(root).startsWith("sg-")) problems.push(`${run.pack}: キャッシュの sg- の外 ${dir}`);
    if (dir !== path.join(root, "packs", run.pack)) problems.push(`${run.pack}: パック ID と違うフォルダ ${dir}`);
    if (dirs.has(dir.toLowerCase())) problems.push(`${run.pack}: ほかのパックと同じフォルダ ${dir}`);
    dirs.add(dir.toLowerCase());
    for (const cfg of [run.sgconfig, ...Object.values(run.sgconfigs).map(String)]) {
      if (path.dirname(cfg) !== dir) problems.push(`${run.pack}: 設定が自分のフォルダの外 ${cfg}`);
      const ruleDirs = (YAML.parse(fs.readFileSync(cfg, "utf8")) as { ruleDirs?: string[] }).ruleDirs ?? [];
      for (const d of ruleDirs) if (!inside(dir, path.resolve(dir, d))) problems.push(`${run.pack}: ${path.basename(cfg)} の ruleDirs ${d} がフォルダの外`);
    }
    const expected = compiled.rules
      .filter((r) => r.pack === run.pack)
      .flatMap((r) => (r.language === "TypeScript" ? [`rules/TypeScript/${r.id}.yml`, `rules/Tsx/${r.id}__tsx.yml`] : [`rules/${r.language}/${r.id}.yml`]))
      .map((f) => f.toLowerCase())
      .sort();
    const found = filesUnder(dir).filter((f) => f.startsWith("rules/"));
    const actual = found.map((f) => f.toLowerCase()).sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      const extra = actual.filter((f) => !expected.includes(f));
      const missing = expected.filter((f) => !actual.includes(f));
      problems.push(`${run.pack}: ルールのファイルが違う（余分：${extra.join("、")}／足りない：${missing.join("、")}）`);
    }
    for (const f of found) {
      const doc = YAML.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { id?: unknown };
      if (`${String(doc.id)}.yml` !== path.basename(f)) problems.push(`${run.pack}: ${f} の id が ${String(doc.id)}`);
    }
  }
  if (roots.size > 1) problems.push(`sg- のフォルダが複数：${[...roots].join("、")}`);
  if (!compiled.astGrep.some((r) => r.pack === CORE_PACK)) problems.push("中核のパックの設定がない");
  for (const r of compiled.rules) {
    if (!compiled.astGrep.some((run) => run.pack === r.pack)) problems.push(`${r.id}: パック ${r.pack} の設定がない`);
  }
  return problems;
}

/** 副スタイルを、maintainable を id だけ変えて複製したパック（フォルダ名 = id）に入れ替える */
function useSecondaryNamed(paths: ProjectPaths, id: string): void {
  const dir = path.join(paths.packsDir, id);
  // 同じ名前のフォルダ（大文字小文字だけ違う中核のフォルダなど）がすでにあるなら、作らずに参照だけ書く
  if (!fs.existsSync(dir)) {
    copyPack(path.join(BUNDLED_PACKS_DIR, "maintainable"), path.join(os.tmpdir(), underTmp(dir)));
    const metaFile = path.join(dir, "pack.yaml");
    const meta = YAML.parse(fs.readFileSync(metaFile, "utf8")) as Record<string, unknown>;
    writeInTmp(metaFile, YAML.stringify({ ...meta, id }));
  }
  editProfile(paths, { secondary: [{ pack: id, weight: 0.5 }] });
}

/** compile する。パックや設定の確かめで拒否したら null（それ以外の失敗はそのまま投げる） */
function compileOrRejected(paths: ProjectPaths, what: string): Compiled | null {
  try {
    return compile(paths);
  } catch (err) {
    assert.match((err as Error).message, REJECTED, `${what}：確かめ以外の理由で失敗した`);
    return null;
  }
}

/** キャッシュのフォルダやファイルの名前、中核のパックと大文字小文字・空白だけ違う名前 */
const PACK_IDS = ["packs", "setup.json", "empty", "rules", "sgconfig.yml", "sg-x", "Security-Resilience", "security-resilience.tmp", " security-resilience"];

/** 副スタイルに足す、ほかのパックの設定に紛れ込もうとするルール（ID・言語の名前でフォルダやファイルとぶつける） */
const TRICKY_RULES: Record<string, unknown>[] = [
  { id: "sgconfig", language: "TypeScript" },
  { id: "setup.json", language: "TypeScript" },
  { id: `${CORE_RULE}.tsx`, language: "TypeScript" },
  { id: "zz-py", language: "Python" },
  { id: "zz-tsx", language: "Tsx" },
  { id: "zz-rules", language: "rules" },
  { id: "zz-packs", language: "packs" },
  { id: "zz-lower", language: "typescript" },
].map((r) => ({ ...r, severity: "error", message: "x", metadata: { principle: "MNT-TEST-003" }, rule: { pattern: "NEVER_MATCHES()" } }));

test(
  "baseline: 主と副のパックは別々のフォルダの設定になり、それぞれ自分のルールだけを読む",
  logged("baseline", () => {
    const paths = setupProject();
    const compiled = compile(paths);
    assert.deepEqual(compiled.astGrep.map((r) => r.pack), [CORE_PACK, "maintainable"]);
    assert.deepEqual(isolationProblems(paths, compiled), []);
    assert.ok(compiled.rules.some((r) => r.pack === "maintainable"), "副スタイルのルールがない（準備の失敗）");
  }),
);

test(
  "attack: パック ID をキャッシュのフォルダやファイルの名前（packs・setup.json・empty・rules など）や、中核と大文字小文字・空白だけ違う名前にしても、ほかのパックの設定とぶつからない",
  logged("pack-ids", () => {
    const accepted: string[] = [];
    for (const id of PACK_IDS) {
      const paths = setupProject();
      useSecondaryNamed(paths, id);
      const compiled = compileOrRejected(paths, `パック ID「${id}」`);
      if (compiled === null) continue;
      accepted.push(id);
      assert.deepEqual(isolationProblems(paths, compiled), [], `パック ID「${id}」：設定が混ざった`);
      assert.ok(compiled.astGrep.some((r) => r.pack === id), `パック ID「${id}」：副スタイルの設定がない（準備の失敗）`);
    }
    console.error(`[diag] 受け付けたパック ID：${JSON.stringify(accepted)}`);
    assert.ok(accepted.length > 0, "どのパック ID も試せていない（準備の失敗）");
  }),
);

test(
  "attack: 副スタイルのルールの ID や言語の名前を、キャッシュのファイルやフォルダの名前（sgconfig・setup.json・rules・packs・小文字の言語名）にしても、中核の設定には紛れ込まない",
  logged("tricky-rules", () => {
    const paths = setupProject();
    const packDir = path.join(paths.packsDir, "maintainable");
    const principle = loadPack(packDir).principles.find((p) => p.id === "MNT-TEST-003");
    assert.ok(principle, "MNT-TEST-003 がない（準備の失敗）");
    const ids = TRICKY_RULES.map((r) => String(r.id));
    const checks = { ...principle.checks, static: [...(principle.checks.static ?? []), ...ids] };
    writeInTmp(path.join(packDir, "principles", "MNT-TEST-003.yaml"), YAML.stringify({ ...principle, checks }));
    writeInTmp(path.join(packDir, "rules", "ZZ-added.yml"), TRICKY_RULES.map((r) => YAML.stringify(r)).join("---\n"));
    const compiled = compileOrRejected(paths, "紛らわしい名前のルール");
    if (compiled === null) return;
    // 言語の名前が ast-grep の言語でないもの（rules・packs）は、ast-grep を起動できる環境では compile が読めないルールとして外し、
    // 起動できない環境（攻撃の実行環境など）では外さない。どちらでも有効なまま残る紛らわしい名前で確かめる
    assert.ok(compiled.rules.some((r) => r.id === "sgconfig"), "足したルールが有効になっていない（準備の失敗）");
    assert.deepEqual(isolationProblems(paths, compiled), [], "副スタイルのルールが、ほかのパックの設定に紛れ込んだ");
  }),
);
