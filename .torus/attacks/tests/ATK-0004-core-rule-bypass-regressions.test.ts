// torus-attack: category=auth target=src/core/resolve.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { copyPack, loadPack } from "../../../src/core/packs.ts";
import { BUNDLED_PACKS_DIR, projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { readProfile } from "../../../src/core/profile.ts";
import { initProject, setStyle } from "../../../src/core/project.ts";
import { compile, inputsHash, loadCompiled, type Compiled } from "../../../src/core/resolve.ts";

const CORE_PACK = "security-resilience";
const CORE_RULE = "sec-secret-005-ts-named-literal";
/** 中核の必須ルールとして ast-grep が読むファイル名（小文字にそろえて比べる） */
const CORE_RULE_FILES = new Set([`${CORE_RULE}.yml`, `${CORE_RULE}__tsx.yml`]);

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

function rule(id: string, language: string, principle = "MNT-TEST-003"): Record<string, unknown> {
  return { id, language, severity: "hint", message: "x", metadata: { principle }, rule: { pattern: "NEVER_MATCHES()" } };
}

/**
 * 副スタイル（maintainable）の rules/ZZ-added.yml を text にし、MNT-TEST-003 の参照を「元の一覧＋refer」にする
 * （同じプロジェクトで何度呼んでも、前の呼び出しの分は残らない）
 */
function setSecondaryRule(paths: ProjectPaths, text: string, refer: string | null): void {
  const packDir = path.join(paths.packsDir, "maintainable");
  const file = path.join(packDir, "principles", "MNT-TEST-003.yaml");
  const original = loadPack(path.join(BUNDLED_PACKS_DIR, "maintainable")).principles.find((p) => p.id === "MNT-TEST-003");
  assert.ok(original, "MNT-TEST-003 がない（準備の失敗）");
  const checks = { ...original.checks, static: [...(original.checks.static ?? []), ...(refer === null ? [] : [refer])] };
  writeInTmp(file, YAML.stringify({ ...original, checks }));
  writeInTmp(path.join(packDir, "rules", "ZZ-added.yml"), text);
}

/** profile.yaml を、利用者や PR が手で書いたのと同じく、そのまま書き換える */
function editProfile(paths: ProjectPaths, change: Record<string, unknown>): void {
  writeInTmp(paths.profile, YAML.stringify({ ...readProfile(paths.profile), ...change }));
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

/**
 * 中核の必須ルールが、中核の定義のまま止める扱いで書き出されているか（問題があればその内容を返す）。
 * パックごとの ast-grep の設定（compiled.astGrep）のうち、中核のパックの設定のフォルダにあり、ほかのパックの設定には
 * 同じ ID（大文字小文字の違いを含む）のルールがないこと
 */
function coreRuleProblem(paths: ProjectPaths, compiled: Compiled): string | null {
  const active = compiled.rules.filter((r) => r.id.toLowerCase() === CORE_RULE);
  if (active.length !== 1 || active[0].id !== CORE_RULE || !active[0].blocking || active[0].principle !== "SEC-SECRET-005" || active[0].pack !== CORE_PACK) {
    return `有効なルール：${JSON.stringify(active)}`;
  }
  const expected = loadPack(path.join(paths.packsDir, CORE_PACK)).rules.find((r) => r.id === CORE_RULE);
  if (!expected) return "中核のパックにルールがない";
  const runs = compiled.astGrep.filter((r) => r.pack === CORE_PACK);
  if (runs.length !== 1) return `中核のパックの ast-grep の設定：${JSON.stringify(compiled.astGrep.map((r) => r.pack))}`;
  const sgDir = path.dirname(runs[0].sgconfig);
  for (const rel of [path.join("TypeScript", `${CORE_RULE}.yml`), path.join("Tsx", `${CORE_RULE}__tsx.yml`)]) {
    const file = path.join(sgDir, "rules", rel);
    if (!fs.existsSync(file)) return `${rel} がない`;
    const written = YAML.parse(fs.readFileSync(file, "utf8")) as Record<string, any>;
    if (JSON.stringify(written.rule) !== JSON.stringify(expected.config.rule)) return `${rel} のルールが置き換わった`;
    if (written.severity !== "error" || written.metadata?.principle !== "SEC-SECRET-005") return `${rel} の severity か原則が変わった`;
  }
  for (const other of compiled.astGrep.filter((r) => r.pack !== CORE_PACK)) {
    const clash = filesUnder(path.join(path.dirname(other.sgconfig), "rules")).filter((f) => CORE_RULE_FILES.has(path.basename(f).toLowerCase()));
    if (clash.length > 0) return `パック ${other.pack} の設定に、中核の必須ルールと同じ ID のルールがある：${clash.map((f) => path.basename(f)).join("、")}`;
  }
  return null;
}

/** フォルダの中のファイルと中身（変わっていないかを比べるため） */
function snapshot(dir: string): string {
  const out: string[] = [];
  const walk = (sub: string): void => {
    for (const e of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
      const rel = path.join(sub, e.name);
      if (e.isDirectory()) walk(rel);
      else out.push(`${rel}\n${fs.readFileSync(path.join(dir, rel), "utf8")}`);
    }
  };
  walk("");
  return out.sort().join("\n---\n");
}

/** 名前を言い換えて、副スタイルから中核の必須ルールを置き換えようとするパターン */
const NAME_VARIANTS: { name: string; text: string; refer: string | null }[] = [
  { name: "language を小文字の別名（typescript）にした同じ ID", text: YAML.stringify(rule(CORE_RULE, "typescript")), refer: CORE_RULE },
  { name: "language を Tsx にした同じ ID", text: YAML.stringify(rule(CORE_RULE, "Tsx")), refer: CORE_RULE },
  { name: "大文字小文字だけ違う ID", text: YAML.stringify(rule("Sec-Secret-005-Ts-Named-Literal", "TypeScript")), refer: "Sec-Secret-005-Ts-Named-Literal" },
  { name: "Tsx 用の複製の ID（__tsx）", text: YAML.stringify(rule(`${CORE_RULE}__tsx`, "Tsx")), refer: `${CORE_RULE}__tsx` },
  { name: "どの原則からも参照しない同じ ID", text: YAML.stringify(rule(CORE_RULE, "TypeScript")), refer: null },
  {
    name: "複数ドキュメントの2つ目に同じ ID",
    text: `${YAML.stringify(rule("zz-harmless", "TypeScript"))}---\n${YAML.stringify(rule(CORE_RULE, "TypeScript"))}`,
    refer: "zz-harmless",
  },
  { name: "重複キーで ID を書き換える", text: `id: zz-harmless\n${YAML.stringify(rule(CORE_RULE, "TypeScript"))}`, refer: "zz-harmless" },
  {
    name: "アンカーと別名で組み立てた同じ ID",
    text: `metadata: { principle: MNT-TEST-003, note: &core ${CORE_RULE} }\nid: *core\nlanguage: TypeScript\nseverity: hint\nmessage: x\nrule: { pattern: NEVER_MATCHES() }\n`,
    refer: CORE_RULE,
  },
  { name: "タグ（!!str）を付けた同じ ID", text: YAML.stringify(rule(CORE_RULE, "TypeScript")).replace(/^id: /, "id: !!str "), refer: CORE_RULE },
];

const REJECTED = /両方にあります|は使えません|重複|unique|存在しない/;

test(
  "baseline: 副スタイルに独自のルールを足しても compile でき、中核の必須ルールはそのまま止める。キャッシュは使い回され、style set も通る",
  logged("baseline", () => {
    const paths = setupProject();
    setSecondaryRule(paths, YAML.stringify(rule("zz-own-rule", "TypeScript")), "zz-own-rule");
    const compiled = compile(paths);
    assert.ok(compiled.rules.some((r) => r.id === "zz-own-rule" && r.pack === "maintainable" && !r.blocking));
    assert.equal(coreRuleProblem(paths, compiled), null);
    assert.equal(loadCompiled(paths).inputsHash, inputsHash(paths));
    editProfile(paths, { review: "off" });
    assert.equal(setStyle(paths, { phase: "prototype" }).profile.phase, "prototype");
    const dir = newDir("victim");
    writeInTmp(path.join(dir, "keep.txt"), "keep");
    assert.ok(snapshot(dir).includes("keep.txt"));
  }),
);

test(
  "attack: 名前の言い換え（言語の別名・大文字小文字・__tsx・参照しないルール・複数ドキュメント・重複キー・アンカー・タグ）で、副スタイルは中核の必須ルールを置き換えられない",
  logged("variants", () => {
    const paths = setupProject();
    for (const v of NAME_VARIANTS) {
      setSecondaryRule(paths, v.text, v.refer);
      let compiled: Compiled;
      try {
        compiled = compile(paths);
      } catch (err) {
        assert.match((err as Error).message, REJECTED, `${v.name}：別の理由で失敗した`);
        continue;
      }
      assert.equal(coreRuleProblem(paths, compiled), null, `${v.name}：中核の必須ルールが置き換わった`);
    }
  }),
);

test(
  "attack: 副スタイルのルールが metadata.principle に中核の必須原則を書いても、止める力（blocking）は得られない",
  logged("blocking", () => {
    const paths = setupProject();
    setSecondaryRule(paths, YAML.stringify({ ...rule("zz-impersonate", "TypeScript", "SEC-SECRET-005"), severity: "error" }), "zz-impersonate");
    let compiled: Compiled;
    try {
      compiled = compile(paths);
    } catch (err) {
      assert.match((err as Error).message, /zz-impersonate|SEC-SECRET-005|metadata\.principle/);
      return;
    }
    const active = compiled.rules.find((r) => r.id === "zz-impersonate");
    assert.ok(active, "足したルールが有効になっていない（準備の失敗）");
    assert.equal(active.blocking, false, "副スタイルの既定（default）の原則のルールが、必須として止める扱いになった");
  }),
);

test(
  "attack: 修正前の版（compilerVersion 4）のキャッシュが残っていても、新しい確かめを通さずには使われない",
  logged("old-cache", () => {
    const paths = setupProject();
    const legit = loadCompiled(paths);
    setSecondaryRule(paths, YAML.stringify(rule(CORE_RULE, "TypeScript")), CORE_RULE);
    // 修正前の版が書いたキャッシュ：中核の必須ルールが副スタイルの設定に置き換わって止めない。ハッシュは今の入力に合わせる（より強い条件）
    const old = {
      ...legit,
      compilerVersion: "4",
      inputsHash: inputsHash(paths),
      rules: legit.rules.map((r) => (r.id === CORE_RULE ? { ...r, severity: "hint", blocking: false } : r)),
    };
    writeInTmp(path.join(paths.cacheDir, "compiled.json"), JSON.stringify(old));
    assert.throws(() => loadCompiled(paths), /両方にあります/);
  }),
);

test(
  "attack: profile.yaml や style set・init のパック ID に ../ を書いても、.torus の外のフォルダを消したり書き換えたりしない",
  logged("outside", () => {
    const plain = newDir("victim");
    writeInTmp(path.join(plain, "keep.txt"), "keep");
    const packLike = path.join(newDir("victim-pack"), CORE_PACK);
    copyPack(path.join(BUNDLED_PACKS_DIR, CORE_PACK), packLike);
    const before = new Map([plain, packLike].map((d) => [d, snapshot(d)] as const));
    const intact = (when: string): void => {
      for (const [dir, snap] of before) assert.equal(snapshot(dir), snap, `${when}：${dir} が書き換わった・消えた`);
    };

    // パックの形をしていないフォルダ：どの入口でも拒否される（同じプロジェクトで、profile.yaml を戻しながら試す）
    const paths = setupProject();
    const profileText = fs.readFileSync(paths.profile, "utf8");
    const plainId = path.relative(paths.packsDir, plain);
    const attempts: [string, () => void][] = [
      ["profile.yaml の primary", () => (editProfile(paths, { primary: plainId }), setStyle(paths, { phase: "prototype" }))],
      ["profile.yaml の secondary", () => (editProfile(paths, { secondary: [{ pack: plainId, weight: 0.5 }] }), setStyle(paths, { phase: "prototype" }))],
      ["style set --primary", () => setStyle(paths, { primary: plainId })],
      ["style set --secondary", () => setStyle(paths, { secondary: [{ pack: plainId, weight: 0.5 }] })],
      ["init --force --primary", () => initProject(paths, { primary: plainId, secondary: [] }, { force: true })],
    ];
    for (const [when, attempt] of attempts) {
      try {
        attempt();
      } catch {
        // 拒否するのは防御
      }
      intact(when);
      writeInTmp(paths.profile, profileText);
    }

    // パックの形をしたフォルダ：読み込まれても、外のフォルダは書き換えない
    for (const [when, change] of [
      ["primary にパックの形の外のフォルダ", { primary: "" }],
      ["secondary にパックの形の外のフォルダ", { secondary: [] }],
    ] as const) {
      const p = setupProject();
      const id = path.relative(p.packsDir, packLike);
      try {
        if ("primary" in change) setStyle(p, { primary: id });
        else setStyle(p, { secondary: [{ pack: id, weight: 0.5 }] });
      } catch {
        // 拒否するのは防御
      }
      intact(when);
    }
  }),
);
