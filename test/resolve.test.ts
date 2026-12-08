import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { loadCacheKey, writeSignedFile } from "../src/core/cache.ts";
import { check } from "../src/core/checker.ts";
import { projectPaths } from "../src/core/paths.ts";
import { readProfile, writeProfile } from "../src/core/profile.ts";
import { compile, loadCompiled } from "../src/core/resolve.ts";
import { addSecondaryRule as addRule, setupProject, SQL_VIOLATION, tmpDir, write } from "./helpers.ts";

test("ast-grep の設定はパックごと・ファイルの言語ごとに作り、そのパックのその言語のルールだけを読み込む", () => {
  const { compiled } = setupProject();
  const read = (file: string | undefined) => YAML.parse(fs.readFileSync(file!, "utf8"));
  assert.deepEqual(compiled.astGrep.map((r) => r.pack), ["security-resilience", "maintainable"]);
  for (const run of compiled.astGrep) {
    assert.deepEqual(Object.keys(run.sgconfigs).sort(), ["go", "java", "javascript", "python", "rust", "typescript"]);
    // ruleDirs には、ルールのフォルダではなくファイルを1つずつ書く（フォルダを歩かせると、プロジェクトの .ignore なども読む）
    const rulesDir = path.join(path.dirname(run.sgconfig), "rules");
    const filesOf = (...languages: string[]) =>
      languages.flatMap((l) => fs.readdirSync(path.join(rulesDir, l)).map((f) => `rules/${l}/${f}`)).sort();
    const listed = (file: string | undefined) => [...(read(file).ruleDirs as string[])].sort();
    assert.deepEqual(listed(run.sgconfigs.rust), filesOf("Rust"));
    assert.deepEqual(listed(run.sgconfigs.typescript), filesOf("TypeScript", "Tsx"));
    assert.deepEqual(listed(run.sgconfigs.javascript), filesOf("Tsx"));
    assert.deepEqual(read(run.sgconfigs.javascript).languageGlobs, { tsx: ["*.js", "*.mjs", "*.cjs", "*.jsx"] });
    assert.equal(read(run.sgconfigs.rust).languageGlobs, undefined);
    assert.deepEqual(listed(run.sgconfig), filesOf(...fs.readdirSync(rulesDir)));
    // 設定のフォルダには、そのパックのルールだけがある（ほかのパックの壊れたルールに巻き込まれない）
    const own = new Set(compiled.rules.filter((r) => r.pack === run.pack).map((r) => `${r.id}.yml`));
    const files = fs.readdirSync(path.join(path.dirname(run.sgconfig), "rules", "Rust"));
    assert.ok(files.length > 0 && files.every((f) => own.has(f)), run.pack);
  }
});

test("必須の原則が先頭に並ぶ", () => {
  const { compiled } = setupProject();
  const levels = compiled.principles.map((p) => p.level);
  const firstOther = levels.findIndex((l) => l !== "mandatory");
  assert.ok(firstOther > 0, "必須の原則がある");
  assert.ok(levels.slice(firstOther).every((l) => l !== "mandatory"), "必須は先頭にまとまっている");
  assert.deepEqual(
    compiled.principles.map((p) => p.rank),
    compiled.principles.map((_, i) => i),
  );
});

test("同じレベルでは主スタイルが副スタイルより先に来る", () => {
  const { compiled } = setupProject();
  const rankOf = (id: string) => compiled.principles.find((p) => p.id === id)!.rank;
  const primary = compiled.principles.filter((p) => p.pack === "security-resilience" && p.level === "default");
  const secondary = compiled.principles.filter((p) => p.pack === "maintainable" && p.level === "default");
  assert.ok(primary.length > 0 && secondary.length > 0);
  assert.ok(Math.max(...primary.map((p) => rankOf(p.id))) < Math.min(...secondary.map((p) => rankOf(p.id))));
});

test("主と副を入れ替えると、優先も入れ替わる", () => {
  const { compiled } = setupProject({ primary: "maintainable", secondary: [{ pack: "security-resilience", weight: 0.5 }] });
  const rankOf = (id: string) => compiled.principles.find((p) => p.id === id)!.rank;
  const mnt = compiled.principles.filter((p) => p.pack === "maintainable" && p.level === "default");
  const sec = compiled.principles.filter((p) => p.pack === "security-resilience" && p.level === "default");
  assert.ok(Math.max(...mnt.map((p) => rankOf(p.id))) < Math.min(...sec.map((p) => rankOf(p.id))));
  // 必須は主副に関係なく先頭
  assert.equal(compiled.principles[0].level, "mandatory");
});

test("必須の原則を disable しても外れず、warning が出る", () => {
  const { paths } = setupProject();
  const profile = readProfile(paths.profile);
  profile.overrides.disable = ["SEC-INJ-002", "MNT-TYPE-006"];
  writeProfile(paths.profile, profile);
  const compiled = compile(paths);
  assert.ok(compiled.principles.some((p) => p.id === "SEC-INJ-002"), "必須は残る");
  assert.ok(compiled.warnings.some((w) => w.includes("SEC-INJ-002")));
  assert.ok(!compiled.principles.some((p) => p.id === "MNT-TYPE-006"), "default は外れる");
  assert.ok(compiled.skipped.some((s) => s.id === "MNT-TYPE-006"));
});

test("overrides.paths に必須の原則を書いても外れず、warning が出る。必須でない原則は残す", () => {
  const { paths } = setupProject();
  const profile = readProfile(paths.profile);
  profile.overrides.paths = { "scripts/**": { disable: ["SEC-INJ-002", "MNT-TYPE-006"] } };
  writeProfile(paths.profile, profile);
  const compiled = compile(paths);
  assert.deepEqual(compiled.profile.overrides.paths, { "scripts/**": { disable: ["MNT-TYPE-006"] } });
  assert.ok(
    compiled.warnings.some((w) => w.includes("overrides.paths") && w.includes("scripts/**") && w.includes("SEC-INJ-002")),
    compiled.warnings.join("\n"),
  );
});

test("prototype では advisory の原則と info のルールが外れる", () => {
  const production = setupProject({ primary: "simple-readable", secondary: [{ pack: "maintainable", weight: 0.5 }] });
  assert.ok(production.compiled.principles.some((p) => p.level === "advisory"));
  assert.ok(production.compiled.rules.some((r) => r.severity === "info"));

  const prototype = setupProject({
    primary: "simple-readable",
    secondary: [{ pack: "maintainable", weight: 0.5 }],
    phase: "prototype",
  });
  assert.ok(prototype.compiled.principles.every((p) => p.level !== "advisory"));
  assert.ok(prototype.compiled.rules.every((r) => r.severity !== "info"));
  assert.ok(prototype.compiled.skipped.some((s) => s.reason.includes("prototype")));
});

test("原則の向きが逆なら、優先される側が軸の勝者になる", () => {
  // 必須の SEC-IV-001（抽象化を増やす）が、SIM-ABS-010（減らす）より先に来る
  const security = setupProject({ primary: "security-resilience", secondary: [{ pack: "simple-readable", weight: 0.5 }] });
  const abstraction = security.compiled.axes.find((a) => a.axis === "abstraction");
  assert.ok(abstraction);
  assert.equal(abstraction.preferred, "more");
  assert.ok(abstraction.winners.includes("SEC-IV-001"));
  assert.ok(abstraction.yielding.includes("SIM-ABS-010"));

  // どの軸でも、勝つのは「最も優先度の高い原則」の向き
  for (const combo of [
    { primary: "simple-readable", secondary: [{ pack: "maintainable", weight: 0.5 }] },
    { primary: "maintainable", secondary: [{ pack: "simple-readable", weight: 0.5 }] },
  ]) {
    const { compiled } = setupProject(combo);
    assert.ok(compiled.axes.length > 0);
    for (const axis of compiled.axes) {
      const onAxis = compiled.principles
        .filter((p) => p.tensions?.some((t) => t.axis === axis.axis))
        .sort((a, b) => a.rank - b.rank);
      const top = onAxis[0].tensions!.find((t) => t.axis === axis.axis)!.direction;
      assert.equal(axis.preferred, top);
      assert.ok(axis.winners.includes(onAxis[0].id));
      assert.ok(axis.yielding.length > 0);
    }
  }
});

test("loadCompiled は設定が変わると作り直す", () => {
  const { paths } = setupProject();
  const before = loadCompiled(paths);
  assert.equal(loadCompiled(paths).inputsHash, before.inputsHash);
  const profile = readProfile(paths.profile);
  profile.phase = "prototype";
  writeProfile(paths.profile, profile);
  const after = loadCompiled(paths);
  assert.notEqual(after.inputsHash, before.inputsHash);
  assert.equal(after.profile.phase, "prototype");
});

/**
 * 副スタイル（maintainable）のパックにルールを1本足す。refer なら MNT-TEST-003 から参照させ、
 * compile が書き出すルールにする（参照されないルールは書き出されない）
 */
test("副スタイルのパックが、ほかのパックと同じ ID のルールを持つと compile はエラーにする（中核の必須ルールを置き換えさせない）", () => {
  const { root, paths } = setupProject();
  addRule(root, { id: "sec-secret-005-ts-named-literal", language: "TypeScript" });
  assert.throws(
    () => compile(paths),
    /ルール sec-secret-005-ts-named-literal が security-resilience と maintainable の両方にあります/,
  );
});

test("ルール ID や language にパスの区切りを含むパックは読み込まず、キャッシュの外に何も書かない", () => {
  const cases = [
    { names: { id: "../../../../../escaped", language: "TypeScript" }, outside: "escaped.yml" },
    { names: { id: "escaped-lang", language: "../../../../escaped-dir" }, outside: "escaped-dir" },
  ];
  for (const { names, outside } of cases) {
    const { root, paths } = setupProject();
    addRule(root, names, { refer: true });
    assert.throws(() => compile(paths), /は使えません/, JSON.stringify(names));
    assert.ok(!fs.existsSync(path.join(root, outside)), `${outside} がキャッシュの外に書かれた`);
  }
});

test("大文字小文字だけが違う ID でも、中核のルールを置き換えさせない", () => {
  const { root, paths } = setupProject();
  addRule(root, { id: "SEC-SECRET-005-TS-NAMED-LITERAL", language: "TypeScript" });
  assert.throws(() => compile(paths), /両方にあります（sec-secret-005-ts-named-literal と大文字小文字だけが違います）/);
});

test("副スタイルのルールが metadata.principle に中核の必須原則を書いても、指摘は参照する原則のものになる", () => {
  const { root, paths } = setupProject();
  const fields = { id: "zz-impersonate", language: "TypeScript", severity: "warning", metadata: { principle: "SEC-SECRET-005" } };
  addRule(root, { ...fields, rule: { pattern: "console.log($$$)" } }, { refer: true });
  write(root, "src/app.ts", 'export function f(): void {\n  console.log("x");\n}\n');
  const finding = check(paths, compile(paths), { paths: ["src/app.ts"] }).findings.find((f) => f.ruleId === "zz-impersonate");
  assert.ok(finding, "足したルールの指摘が出ない（準備の失敗）");
  assert.equal(finding.principle, "MNT-TEST-003");
  assert.equal(finding.blocking, false);
});

test("profile.yaml のパック ID に ../ があると、.torus/packs の外のパックを読まない", () => {
  const { paths } = setupProject();
  fs.writeFileSync(paths.profile, fs.readFileSync(paths.profile, "utf8").replace(/^primary: .*$/m, "primary: ../../outside"));
  assert.throws(() => compile(paths), /profile\.yaml: primary のパック \.\.\/\.\.\/outside は使えません/);
});

test("pack.yaml の id がフォルダ名と違うと、compile はエラーにする（lock.json が別のフォルダを照合しないように）", () => {
  const { paths } = setupProject();
  const file = path.join(paths.packsDir, "maintainable", "pack.yaml");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^id: maintainable$/m, "id: other"));
  assert.throws(() => compile(paths), /パック maintainable の pack\.yaml の id が other です/);
});

test("選んだパックのフォルダがシンボリックリンクなら読まない", () => {
  const { paths } = setupProject();
  const dir = path.join(paths.packsDir, "maintainable");
  const elsewhere = path.join(tmpDir(), "maintainable");
  fs.cpSync(dir, elsewhere, { recursive: true });
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(elsewhere, dir);
  assert.throws(() => compile(paths), /パック maintainable のフォルダがシンボリックリンクです/);
});

test("ast-grep が読めないルールは、そのルールだけを外す。同じパックのほかのルールは検査し、外したルールの言語を検査するときは errors で知らせる", () => {
  const { root, paths } = setupProject();
  addRule(root, { id: "zz-console", language: "TypeScript", severity: "warning", rule: { pattern: "console.log($$$)" } }, { refer: true });
  addRule(root, { id: "zz-broken", language: "Java", rule: { regex: "(" } }, { refer: true });
  write(root, "src/app.ts", 'export function f(): void {\n  console.log("x");\n}\n');
  const compiled = compile(paths);
  assert.deepEqual(compiled.brokenRules.map((b) => `${b.pack}/${b.id}`), ["maintainable/zz-broken"]);
  assert.deepEqual(compiled.astGrep.map((r) => r.pack), ["security-resilience", "maintainable"]);
  assert.ok(compiled.warnings.some((w) => w.includes("zz-broken") && w.includes("maintainable")), compiled.warnings.join("\n"));
  const ts = check(paths, compiled, { paths: ["src/app.ts"] });
  assert.ok(ts.findings.some((f) => f.ruleId === "zz-console"), "同じパックのほかのルールが外れた");
  assert.deepEqual(ts.errors, []);
  const all = check(paths, compiled);
  assert.ok(all.errors.some((e) => e.includes("zz-broken")), all.errors.join("\n"));
  // 外したルールのほかは検査できているので、検査できなかったパックには入れない（フックは基準を作る）
  assert.deepEqual(all.packsFailed, []);
});

test("書き換えた・持ち込まれた compiled.json は使わず、作り直す", () => {
  const { paths } = setupProject();
  const legit = loadCompiled(paths);
  const forged = { ...legit, rules: legit.rules.map((r) => ({ ...r, blocking: false })) };
  fs.writeFileSync(path.join(paths.cacheDir, "compiled.json"), JSON.stringify(forged, null, 2));
  assert.ok(loadCompiled(paths).rules.some((r) => r.blocking), "書き換えた compiled.json がそのまま使われた");
});

test("ホームに鍵を置けないときは、キャッシュを信用せずに毎回作り直す", () => {
  const { paths } = setupProject();
  const legit = loadCompiled(paths);
  const home = process.env.HOME;
  const noKeyHome = tmpDir();
  fs.writeFileSync(path.join(noKeyHome, ".torus-code"), ""); // 同じ名前のファイルを置き、鍵のフォルダを作れないようにする
  process.env.HOME = noKeyHome;
  try {
    fs.writeFileSync(path.join(paths.cacheDir, "compiled.json"), JSON.stringify({ ...legit, rules: [] }));
    assert.ok(loadCompiled(paths).rules.length > 0, "鍵がないのに compiled.json をそのまま使った");
  } finally {
    process.env.HOME = home;
  }
});

test("プロジェクトのフォルダを移しても、キャッシュに残った古い場所の設定を使わずに検査できる", () => {
  const { root, paths } = setupProject();
  loadCompiled(paths);
  const moved = path.join(tmpDir(), "moved");
  fs.renameSync(root, moved);
  const movedPaths = projectPaths(moved);
  write(moved, "src/repo.ts", SQL_VIOLATION);
  const result = check(movedPaths, loadCompiled(movedPaths), { paths: ["src/repo.ts"] });
  assert.deepEqual(result.errors, []);
  assert.ok(result.findings.some((f) => f.principle === "SEC-INJ-002"), "移した先で検査できない");
});

test("印は合うが、別の版が書いた形の compiled.json は、例外にせず作り直す", () => {
  const { paths } = setupProject();
  const key = loadCacheKey(os.homedir());
  assert.ok(key, "鍵がない（準備の失敗）");
  writeSignedFile(path.join(paths.cacheDir, "compiled.json"), JSON.stringify({ compilerVersion: "0", inputsHash: "x" }), key);
  assert.ok(loadCompiled(paths).rules.length > 0);
});

test("印の合う compiled.json は、作り直さずにそのまま使う", () => {
  const { paths } = setupProject();
  const legit = loadCompiled(paths);
  const key = loadCacheKey(os.homedir());
  assert.ok(key, "鍵がない（準備の失敗）");
  writeSignedFile(path.join(paths.cacheDir, "compiled.json"), JSON.stringify({ ...legit, warnings: ["印を付け直した目印"] }, null, 2), key);
  assert.deepEqual(loadCompiled(paths).warnings, ["印を付け直した目印"]);
});

test("キャッシュの ast-grep のルールをその場で書き換えても、使わずに作り直す", () => {
  const { root, paths } = setupProject();
  const legit = loadCompiled(paths);
  write(root, "src/repo.ts", SQL_VIOLATION);
  const core = legit.astGrep.find((r) => r.pack === "security-resilience");
  assert.ok(core, "中核の設定がない（準備の失敗）");
  const ruleDir = path.join(path.dirname(core.sgconfig), "rules", "TypeScript");
  for (const name of fs.readdirSync(ruleDir)) {
    const file = path.join(ruleDir, name);
    fs.writeFileSync(file, YAML.stringify({ ...YAML.parse(fs.readFileSync(file, "utf8")), rule: { pattern: "NEVER_MATCHES()" } }));
  }
  const result = check(paths, loadCompiled(paths), { paths: ["src/repo.ts"] });
  assert.ok(result.findings.some((f) => f.principle === "SEC-INJ-002"), "書き換えたルールがそのまま使われた");
});

test("setup.json を書き換えて中核のパックを外しても、compile はそれを使わずに書き直す", () => {
  const { paths } = setupProject();
  const legit = loadCompiled(paths);
  // sg-<…>/packs/<パック ID>/sgconfig.yml から、sg-<…>/setup.json を求める
  const setup = path.join(path.dirname(path.dirname(path.dirname(legit.astGrep[0].sgconfig))), "setup.json");
  fs.writeFileSync(setup, JSON.stringify({ ...JSON.parse(fs.readFileSync(setup, "utf8")), runs: [] }));
  fs.rmSync(path.join(paths.cacheDir, "compiled.json"));
  assert.ok(loadCompiled(paths).astGrep.some((r) => r.pack === "security-resilience"), "書き換えた setup.json が使われ、中核のパックが外れた");
});
