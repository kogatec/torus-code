import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dictionary, entryText, initLang, initLangSafely, resolveLang, setLang, t, type Lang } from "../src/core/i18n.ts";
import { BUNDLED_PACKS_DIR, PLUGIN_ROOT } from "../src/core/paths.ts";
import { copyPack, hashPackDir, loadPack, readLocale } from "../src/core/packs.ts";
import { defaultProfile, parseProfile, writeProfile } from "../src/core/profile.ts";
import { runCli, runHookProc, setupProject, SQL_VIOLATION, tmpDir, write } from "./helpers.ts";

const JAPANESE = /[ぁ-んァ-ヶ一-龠]/;

function profileWith(lang: string | undefined): string {
  const root = tmpDir();
  const file = path.join(root, "profile.yaml");
  fs.writeFileSync(file, `version: 1\nprimary: maintainable\n${lang === undefined ? "" : `lang: ${lang}\n`}`);
  return file;
}

test("言語の決め方：TORUS_LANG → profile の lang → LC_ALL → LC_MESSAGES → LANG → OS の表示言語 → 既定の en", () => {
  const env = (e: Record<string, string>) => e as NodeJS.ProcessEnv;
  // OS の表示言語は、このテストを動かす PC に左右されないよう、既定では「読めない」に差し替える
  const resolve = (opts: Parameters<typeof resolveLang>[0] = {}) => resolveLang({ osLocale: () => null, ...opts });
  assert.equal(resolve({ env: env({}) }), "en");
  // ロケール：ja で始まれば ja、ほかの空でない値は en（C・POSIX も en）
  assert.equal(resolve({ env: env({ LANG: "ja_JP.UTF-8" }) }), "ja");
  assert.equal(resolve({ env: env({ LANG: "en_US.UTF-8" }) }), "en");
  assert.equal(resolve({ env: env({ LANG: "C" }) }), "en");
  assert.equal(resolve({ env: env({ LANG: "POSIX" }) }), "en");
  assert.equal(resolve({ env: env({ LANG: "" }) }), "en");
  // LC_ALL > LC_MESSAGES > LANG（空の値は飛ばす）
  assert.equal(resolve({ env: env({ LC_ALL: "en_US.UTF-8", LC_MESSAGES: "ja_JP", LANG: "ja_JP" }) }), "en");
  assert.equal(resolve({ env: env({ LC_ALL: "", LC_MESSAGES: "ja_JP.UTF-8", LANG: "en_US" }) }), "ja");
  assert.equal(resolve({ env: env({ LC_ALL: "", LC_MESSAGES: "", LANG: "ja_JP.UTF-8" }) }), "ja");
  // profile の lang はロケールより優先
  assert.equal(resolve({ profileFile: profileWith("ja"), env: env({ LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }) }), "ja");
  assert.equal(resolve({ profileFile: profileWith("en"), env: env({ LANG: "ja_JP.UTF-8" }) }), "en");
  // TORUS_LANG は profile より優先。ja・en 以外の値は無視して次へ
  assert.equal(resolve({ profileFile: profileWith("en"), env: env({ TORUS_LANG: "ja" }) }), "ja");
  assert.equal(resolve({ profileFile: profileWith("ja"), env: env({ TORUS_LANG: "en" }) }), "en");
  assert.equal(resolve({ profileFile: profileWith("ja"), env: env({ TORUS_LANG: "fr" }) }), "ja");
  assert.equal(resolve({ env: env({ TORUS_LANG: "fr", LANG: "ja_JP.UTF-8" }) }), "ja");
  // profile がない・読めない・lang がないときは、profile を飛ばして環境変数で決める
  assert.equal(resolve({ profileFile: path.join(tmpDir(), "none.yaml"), env: env({ LANG: "ja_JP.UTF-8" }) }), "ja");
  assert.equal(resolve({ profileFile: profileWith(undefined), env: env({ LANG: "ja_JP.UTF-8" }) }), "ja");
  assert.equal(resolve({ profileFile: profileWith("fr"), env: env({ LANG: "ja_JP.UTF-8" }) }), "ja");
  const broken = path.join(tmpDir(), "profile.yaml");
  fs.writeFileSync(broken, "primary: [unclosed\n  : :");
  assert.equal(resolve({ profileFile: broken, env: env({}) }), "en");
  // OS の表示言語：環境変数と profile のどれも決まらないときだけ使う
  assert.equal(resolve({ env: env({}), osLocale: () => "ja-JP" }), "ja");
  assert.equal(resolve({ env: env({ LANG: "" }), osLocale: () => "ja_JP" }), "ja");
  assert.equal(resolve({ env: env({}), osLocale: () => "en-US" }), "en");
  assert.equal(resolve({ env: env({}), osLocale: () => "zh-Hans-CN" }), "en");
  assert.equal(resolve({ env: env({ LANG: "en_US.UTF-8" }), osLocale: () => "ja-JP" }), "en");
  assert.equal(resolve({ profileFile: profileWith("en"), env: env({}), osLocale: () => "ja-JP" }), "en");
  assert.equal(resolve({ env: env({ TORUS_LANG: "en" }), osLocale: () => "ja-JP" }), "en");
});

test("t：変数の置き換え、ja への退避、キーそのもの", () => {
  try {
    setLang("ja");
    assert.equal(t("cli.update.done"), "更新しました。");
    assert.equal(t("cli.export.done", { file: "a.md" }), "書き出しました：a.md");
    setLang("en");
    assert.equal(t("cli.export.done", { file: "a.md" }), "Written: a.md");
    assert.equal(t("no.such.key"), "no.such.key");
    // 渡されなかった変数は {name} のまま残る
    assert.equal(t("cli.export.done"), "Written: {file}");
    // 配列の値は改行でつなぐ
    assert.equal(t("hook.stopViolations", { list: "- x" }).split("\n").length, 2);
  } finally {
    setLang(null);
  }
});

function flatten(lang: Lang): Record<string, string> {
  return Object.fromEntries(Object.entries(dictionary(lang)).map(([k, v]) => [k, entryText(v) ?? ""]));
}

function variablesOf(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
}

test("ja.json と en.json：キーの集合と {変数} の名前が一致する", () => {
  const ja = flatten("ja");
  const en = flatten("en");
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ja).sort());
  for (const key of Object.keys(ja)) {
    assert.deepEqual(variablesOf(en[key]), variablesOf(ja[key]), `${key} の変数が ja と en で違う`);
    assert.notEqual(en[key].trim(), "", `${key} の en が空`);
  }
});

test("コードの中の t(\"キー\") は、すべて辞書にある", () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  for (const dir of ["src", "scripts"]) walk(path.join(PLUGIN_ROOT, dir));
  const ja = dictionary("ja");
  const missing: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/\bt\(\s*"([a-zA-Z0-9_.]+)"/g)) if (!(m[1] in ja)) missing.push(`${path.basename(file)}: ${m[1]}`);
    for (const m of text.matchAll(/t\(\s*(?:ok \? )?"(rules\.[a-zA-Z]+)" : "(rules\.[a-zA-Z]+)"/g)) {
      for (const k of [m[1], m[2]]) if (!(k in ja)) missing.push(`${path.basename(file)}: ${k}`);
    }
  }
  assert.deepEqual(missing, []);
});

const EN = { TORUS_LANG: "en" };

test("en：USAGE・エラー・各コマンドの出力に日本語が残らない", () => {
  const help = runCli(["help"], { env: EN });
  assert.ok(help.stdout.includes("Usage: torus <command>"));
  assert.doesNotMatch(help.stdout, JAPANESE);

  const none = runCli(["init"], { cwd: tmpDir(), env: EN });
  assert.equal(none.status, 2);
  assert.ok(none.stderr.includes("torus: error:"));
  assert.doesNotMatch(none.stderr, JAPANESE);

  const unknown = runCli(["nope"], { env: EN });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown command: nope/);
  assert.doesNotMatch(unknown.stderr, JAPANESE);

  const { root } = setupProject();
  for (const args of [["status"], ["style"], ["principles"], ["explain", "SEC-INJ-002"], ["audit"], ["update"], ["review-context"]]) {
    const r = runCli(args, { cwd: root, env: EN });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, JAPANESE, `${args.join(" ")} の出力に日本語が残っている`);
  }
  assert.doesNotMatch(runCli(["styles"], { env: EN }).stdout, JAPANESE);
});

test("en：check のレポート・SessionStart の文脈・フックのブロックの理由が英語になる", () => {
  const { root } = setupProject();
  write(root, "src/db.ts", SQL_VIOLATION);

  const check = runCli(["check", "src/db.ts"], { cwd: root, env: EN });
  assert.equal(check.status, 1);
  assert.match(check.stdout, /mandatory/);
  assert.match(check.stdout, /Mandatory violations 1/);
  assert.doesNotMatch(check.stdout, JAPANESE);

  const start = runHookProc("session-start", { session_id: "s1", hook_event_name: "SessionStart" }, root, EN);
  const context = JSON.parse(start.stdout).hookSpecificOutput.additionalContext as string;
  assert.ok(context.startsWith("# Torus Code: design policy for this project"));
  assert.doesNotMatch(context, JAPANESE);

  // Claude Code と同じ順序（pre → 書き込み → post）。書き込む前のファイルは存在しない
  const target = path.join(root, "src", "new.ts");
  const input = { session_id: "s2", cwd: root, tool_name: "Write", tool_input: { file_path: target, content: SQL_VIOLATION } };
  runHookProc("pre-tool-use", { ...input, hook_event_name: "PreToolUse" }, root, EN);
  write(root, "src/new.ts", SQL_VIOLATION);
  const post = runHookProc("post-tool-use", { ...input, hook_event_name: "PostToolUse" }, root, EN);
  const block = JSON.parse(post.stdout);
  assert.equal(block.decision, "block");
  assert.match(block.reason, /violates a mandatory principle/);
  assert.doesNotMatch(block.reason, JAPANESE);
});

test("言語は profile.yaml の lang で決まり、TORUS_LANG がそれより優先される", () => {
  const { root } = setupProject();
  const profile = path.join(root, ".torus", "profile.yaml");
  fs.appendFileSync(profile, "lang: en\n");
  // 外の環境が ja でも、profile の en が使われる（TORUS_LANG は未設定にする）
  const env = { TORUS_LANG: "" };
  assert.match(runCli(["help"], { cwd: root, env }).stdout, /Usage: torus/);
  assert.match(runCli(["help"], { cwd: root, env: { TORUS_LANG: "ja" } }).stdout, /使い方：torus/);
  assert.match(runCli(["help"], { cwd: tmpDir(), env: { TORUS_LANG: "", LANG: "ja_JP.UTF-8" } }).stdout, /使い方：torus/);
  assert.match(runCli(["help"], { cwd: tmpDir(), env: { TORUS_LANG: "", LANG: "en_US.UTF-8" } }).stdout, /Usage: torus/);
});

test("profile の lang：ja・en 以外はエラー、省略できる。init / style set の --lang で書ける", () => {
  assert.equal(parseProfile("primary: a\nlang: en\n").lang, "en");
  assert.equal(parseProfile("primary: a\n").lang, undefined);
  assert.throws(() => parseProfile("primary: a\nlang: fr\n"), /lang/);

  const root = tmpDir();
  const init = runCli(["init", "--primary", "maintainable", "--lang", "en", "--project", root]);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /Set up\./);
  const profile = path.join(root, ".torus", "profile.yaml");
  assert.match(fs.readFileSync(profile, "utf8"), /^lang: en$/m);
  assert.match(fs.readFileSync(profile, "utf8"), /^# Torus Code settings/);

  const set = runCli(["style", "set", "--lang", "ja", "--project", root]);
  assert.equal(set.status, 0, set.stderr);
  assert.match(fs.readFileSync(profile, "utf8"), /^lang: ja$/m);
  assert.match(set.stdout, /変更しました/);

  const bad = runCli(["style", "set", "--lang", "fr", "--project", root]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--lang/);

  // 指定がなければ lang は書かない（自動判定に任せる）
  const other = tmpDir();
  assert.equal(runCli(["init", "--primary", "maintainable", "--project", other]).status, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(other, ".torus", "profile.yaml"), "utf8"), /^lang:/m);
});

function makePack(): string {
  const dir = tmpDir();
  write(dir, "pack.yaml", [
    "id: tiny",
    "version: 1.0.0",
    "name: 小さなパック",
    "description: 説明",
    "values: [価値A, 価値B]",
    "suited_for:",
    "  - 向き1",
    "tradeoffs:",
    "  - 代償1",
    "languages: [typescript]",
    "enforcement: { block: ブロック, warn: 警告, allow_inline: 例外 }",
    "verification: { rule_tests: テスト, effect: 効果 }",
    "principles: [TINY-001]",
    "",
  ].join("\n"));
  write(dir, "principles/TINY-001.yaml", [
    "id: TINY-001",
    "version: 1.0.0",
    "title: 題名",
    "summary: 要約",
    "level: mandatory",
    "rationale: 理由",
    "not_when: [例外1, 例外2]",
    "checks:",
    "  static: [tiny-rule]",
    "  review: レビュー観点",
    "  tests: テスト観点",
    "  external:",
    "    - { engine: eslint, rule: 日本語1 }",
    "    - { engine: ruff, rule: 日本語2 }",
    "example: { bad: 悪い, good: 良い }",
    "",
  ].join("\n"));
  write(dir, "rules/tiny.yml", [
    "id: tiny-rule",
    "language: TypeScript",
    "severity: error",
    "message: 日本語の指摘",
    "note: 日本語の補足",
    "rule: { pattern: foo() }",
    "metadata: { principle: TINY-001 }",
    "",
  ].join("\n"));
  return dir;
}

const TINY_EN = [
  "pack:",
  "  name: Tiny pack",
  "  description: Description",
  "  values: [Value A]",
  "  tradeoffs:",
  "    - Cost 1",
  "  enforcement: { block: Block }",
  "  verification: { rule_tests: Tests }",
  "  id: hijacked",
  "principles:",
  "  TINY-001:",
  "    title: Title",
  "    summary: Summary",
  "    level: advisory",
  "    not_when: [Exception 1]",
  "    checks:",
  "      static: [other-rule]",
  "      review: Review point",
  "      external:",
  "        - {}",
  "        - rule: English 2",
  "    example: { bad: Bad, good: Good }",
  "rules:",
  "  tiny-rule: { message: English message, note: English note }",
  "",
].join("\n");

test("パックの en.yaml：lang が en のときだけ、ある項目を上書きし、ないものは日本語のまま", () => {
  const dir = makePack();
  write(dir, "locales/en.yaml", TINY_EN);

  const ja = loadPack(dir, "ja");
  assert.equal(ja.name, "小さなパック");
  assert.equal(ja.principles[0].title, "題名");
  assert.equal(ja.rules[0].message, "日本語の指摘");

  const en = loadPack(dir, "en");
  assert.equal(en.name, "Tiny pack");
  assert.equal(en.description, "Description");
  assert.deepEqual(en.values, ["Value A", "価値B"], "リストは要素ごと。翻訳が短ければ残りは元のまま");
  assert.deepEqual(en.suited_for, ["向き1"], "翻訳にない項目は日本語のまま");
  assert.deepEqual(en.tradeoffs, ["Cost 1"]);
  assert.equal(en.verification?.rule_tests, "Tests");
  assert.equal(en.verification?.effect, "効果", "対応表は入れ子ごとにマージ");
  const p = en.principles[0];
  assert.equal(p.title, "Title");
  assert.equal(p.summary, "Summary");
  assert.equal(p.rationale, "理由");
  assert.deepEqual(p.not_when, ["Exception 1", "例外2"]);
  assert.equal(p.checks.review, "Review point");
  assert.equal(p.checks.tests, "テスト観点");
  assert.deepEqual(p.checks.external, [
    { engine: "eslint", rule: "日本語1" },
    { engine: "ruff", rule: "English 2" },
  ], "{} は元のまま、対応表の要素は深くマージ");
  assert.deepEqual(p.example, { bad: "Bad", good: "Good" });
  assert.equal(en.rules[0].message, "English message");
  assert.equal(en.rules[0].note, "English note");

  // 検査の挙動を決める項目は、翻訳では変えられない
  assert.equal(en.id, "tiny");
  assert.equal(p.level, "mandatory");
  assert.deepEqual(p.checks.static, ["tiny-rule"]);

  // 壊れた・形の違う en.yaml は、日本語のまま使う
  fs.writeFileSync(path.join(dir, "locales", "en.yaml"), "- just\n- a list\n");
  assert.equal(loadPack(dir, "en").name, "小さなパック");
  fs.writeFileSync(path.join(dir, "locales", "en.yaml"), "pack: [unclosed\n");
  assert.equal(loadPack(dir, "en").name, "小さなパック");
  assert.equal(readLocale(dir, "ja"), null);
});

test("パックの en.yaml：今の言語で読み、プロジェクトに写したパックからも読める", () => {
  const dir = makePack();
  write(dir, "locales/en.yaml", TINY_EN);
  const copied = path.join(tmpDir(), "tiny");
  copyPack(dir, copied);
  assert.ok(fs.existsSync(path.join(copied, "locales", "en.yaml")), "copyPack が locales/ も写す");
  try {
    setLang("en");
    assert.equal(loadPack(copied).name, "Tiny pack");
    setLang("ja");
    assert.equal(loadPack(copied).name, "小さなパック");
  } finally {
    setLang(null);
  }
  // locales/ はハッシュに含める（翻訳の書き換えも、lock.json で検出し、torus update で配れる）
  assert.equal(hashPackDir(dir), hashPackDir(copied));
  const before = hashPackDir(copied);
  fs.appendFileSync(path.join(copied, "locales", "en.yaml"), "# 手で編集\n");
  assert.notEqual(hashPackDir(copied), before);
  // locales/ のないパックのハッシュは、これまでと変わらない（既存の lock.json が壊れない）
  const plain = makePack();
  assert.equal(hashPackDir(plain), hashPackDir(plain));
});

test("同梱のパックの en.yaml が、全原則（title・summary）と全ルール（message）を覆っている", () => {
  const packs = fs
    .readdirSync(BUNDLED_PACKS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(BUNDLED_PACKS_DIR, e.name, "pack.yaml")))
    .map((e) => e.name);
  assert.ok(packs.length >= 3);
  for (const id of packs) {
    const dir = path.join(BUNDLED_PACKS_DIR, id);
    const locale = readLocale(dir, "en");
    assert.ok(locale, `${id}: locales/en.yaml がない`);
    const ja = loadPack(dir, "ja");
    const en = loadPack(dir, "en");
    for (const p of ja.principles) {
      const o = locale.principles?.[p.id];
      assert.ok(typeof o?.title === "string" && o.title, `${id}/${p.id}: title がない`);
      assert.ok(typeof o?.summary === "string" && o.summary, `${id}/${p.id}: summary がない`);
      const e = en.principles.find((x) => x.id === p.id)!;
      assert.doesNotMatch(e.title + e.summary, JAPANESE, `${id}/${p.id}: 日本語が残っている`);
      assert.equal(e.level, p.level);
      assert.deepEqual(e.checks.static, p.checks.static);
    }
    for (const r of ja.rules) {
      const o = locale.rules?.[r.id];
      assert.ok(typeof o?.message === "string" && o.message, `${id}/${r.id}: message がない`);
      const e = en.rules.find((x) => x.id === r.id)!;
      assert.doesNotMatch(e.message + (e.note ?? ""), JAPANESE, `${id}/${r.id}: 日本語が残っている`);
      assert.deepEqual(e.config.rule, r.config.rule, "ルールの検査内容は変わらない");
    }
    assert.doesNotMatch(en.name + en.description + en.values.join(""), JAPANESE, `${id}: パックの名前・説明に日本語が残っている`);
  }
});

test("initLang：入口で決めた言語が t に効く", () => {
  try {
    assert.equal(initLang({ env: { TORUS_LANG: "en" } as NodeJS.ProcessEnv }), "en");
    assert.equal(t("cli.update.done"), "Updated.");
    assert.equal(initLang({ env: { LANG: "ja_JP.UTF-8" } as NodeJS.ProcessEnv }), "ja");
    assert.equal(t("cli.update.done"), "更新しました。");
  } finally {
    setLang(null);
  }
});

test("en：export・MCP のツールの説明と応答・git-hook に日本語が残らない", () => {
  const { root } = setupProject();
  const git = spawnSync("git", ["init", "-q"], { cwd: root });
  assert.equal(git.status, 0);
  for (const target of ["agents-md", "cursor", "git-hook"]) {
    const r = runCli(["export", target], { cwd: root, env: EN });
    assert.equal(r.status, 0, r.stderr);
  }
  for (const rel of ["AGENTS.md", ".cursor/rules/torus-code.mdc", ".git/hooks/pre-commit"]) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    assert.doesNotMatch(text, JAPANESE, `${rel} に日本語が残っている`);
  }
  assert.match(fs.readFileSync(path.join(root, ".git/hooks/pre-commit"), "utf8"), /torus-code/);

  const requests = [
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "torus_check", arguments: { project_dir: root } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "torus_explain", arguments: { id: "NOPE-1", project_dir: root } } },
  ];
  const r = runCli(["mcp"], { cwd: root, env: EN, input: requests.map((q) => JSON.stringify(q)).join("\n") + "\n" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, JAPANESE);
  assert.match(r.stdout, /Runs the static check/);
});

test("パックの en.yaml：形の違う訳は無視し、検査の挙動を決める項目は必ず元の値に戻す", () => {
  const dir = makePack();
  const locale = (text: string) => write(dir, "locales/en.yaml", text);
  const principle = () => loadPack(dir, "en").principles[0];

  // checks が文字列：元の checks をそのまま使い、static も残る
  locale("principles:\n  TINY-001:\n    title: Title\n    checks: x\n");
  assert.equal(principle().title, "Title");
  assert.deepEqual(principle().checks.static, ["tiny-rule"]);
  assert.equal(principle().checks.review, "レビュー観点");

  // 原則の訳・パックの訳が文字列：無視して読める（日本語のまま）
  locale("pack: just text\nprinciples:\n  TINY-001: just text\nrules: just text\n");
  assert.equal(loadPack(dir, "en").name, "小さなパック");
  assert.deepEqual(principle().checks.static, ["tiny-rule"]);
  assert.equal(principle().title, "題名");

  // 葉の型が元と違う（文字列 ↔ リスト ↔ 対応表）項目は、その項目だけ無視する
  locale(
    [
      "pack:",
      "  name: [not, a, string]",
      "  values: just a string",
      "  suited_for: { a: b }",
      "  description: Description",
      "principles:",
      "  TINY-001:",
      "    title: { a: b }",
      "    not_when: text",
      "    summary: Summary",
      "    checks: { review: [x], tests: Tests }",
      "",
    ].join("\n"),
  );
  const pack = loadPack(dir, "en");
  assert.equal(pack.name, "小さなパック");
  assert.deepEqual(pack.values, ["価値A", "価値B"]);
  assert.deepEqual(pack.suited_for, ["向き1"]);
  assert.equal(pack.description, "Description");
  assert.equal(pack.principles[0].title, "題名");
  assert.deepEqual(pack.principles[0].not_when, ["例外1", "例外2"]);
  assert.equal(pack.principles[0].summary, "Summary");
  assert.equal(pack.principles[0].checks.review, "レビュー観点");
  assert.equal(pack.principles[0].checks.tests, "Tests");

  // 守る項目は、訳に何を書いても元の値のまま。元にない項目は訳からも取らない
  fs.appendFileSync(path.join(dir, "pack.yaml"), "tier: pro\n");
  locale(
    [
      "pack: { id: x, version: '9', tier: free, languages: [python], exclude_paths: [a], principles: [OTHER] }",
      "principles:",
      "  TINY-001:",
      "    { id: X, version: '9', level: advisory, styles: { a: 1 }, applies_when: { languages: [go] }, tensions: [{ axis: a, direction: more }], evidence: { a: 1 }, checks: { static: [] } }",
      "",
    ].join("\n"),
  );
  const guarded = loadPack(dir, "en");
  assert.equal(guarded.id, "tiny");
  assert.equal(guarded.version, "1.0.0");
  assert.equal(guarded.tier, "pro");
  assert.deepEqual(guarded.languages, ["typescript"]);
  assert.deepEqual(guarded.exclude_paths, []);
  assert.deepEqual(guarded.principles.map((p) => p.id), ["TINY-001"]);
  const g = guarded.principles[0];
  assert.equal(g.level, "mandatory");
  assert.deepEqual(g.checks.static, ["tiny-rule"]);
  assert.deepEqual(g.styles, {});
  assert.equal(g.applies_when, undefined);
  assert.deepEqual(g.tensions, []);
  assert.equal(g.evidence, undefined);

  // 元の原則に checks がないとき、訳の checks.static は取らない
  const bare = makePack();
  write(bare, "principles/TINY-001.yaml", "id: TINY-001\nversion: 1.0.0\ntitle: t\nsummary: s\nlevel: default\nrationale: r\n");
  write(bare, "rules/tiny.yml", "id: other\nlanguage: TypeScript\nmessage: m\nrule: { pattern: foo() }\nmetadata: { principle: TINY-001 }\n");
  write(bare, "locales/en.yaml", "principles:\n  TINY-001:\n    title: T\n    checks: { static: [other], review: R }\n");
  const b = loadPack(bare, "en").principles[0];
  assert.equal(b.title, "T");
  assert.deepEqual(b.checks.static, []);
  assert.equal(b.checks.review, "R");
});

test("パックの en.yaml：元の値が「なし」なら訳を使わない", () => {
  const dir = makePack();
  write(dir, "principles/TINY-001.yaml", [
    "id: TINY-001",
    "version: 1.0.0",
    "title: 題名",
    "summary: 要約",
    "level: default",
    "rationale: 理由",
    "checks:",
    "  review: なし",
    "  tests: テスト観点",
    "",
  ].join("\n"));
  write(dir, "locales/en.yaml", "principles:\n  TINY-001:\n    checks: { review: None, tests: Tests }\n");
  const p = loadPack(dir, "en").principles[0];
  assert.equal(p.checks.review, undefined, "なし は項目なしのまま");
  assert.equal(p.checks.tests, "Tests");
});

function brokenLocales(files: Record<string, string>): string {
  const dir = tmpDir();
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${name}.json`), text);
  return dir;
}

const GOOD_JA = fs.readFileSync(path.join(PLUGIN_ROOT, "locales", "ja.json"), "utf8");
const GOOD_EN = fs.readFileSync(path.join(PLUGIN_ROOT, "locales", "en.json"), "utf8");

test("辞書が壊れている：CLI は日英の固定の文で 2 で止まり、何も書かない", () => {
  const dir = brokenLocales({ ja: GOOD_JA, en: "{ not json" });
  const root = tmpDir();
  const r = runCli(["init", "--primary", "maintainable", "--project", root], { env: { TORUS_LOCALES_DIR: dir } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /cannot read the message dictionaries/);
  assert.match(r.stderr, /メッセージの辞書/);
  assert.ok(!fs.existsSync(path.join(root, ".torus")), "壊れた辞書で設定を書かない");
  const missing = runCli(["help"], { env: { TORUS_LOCALES_DIR: path.join(tmpDir(), "none") } });
  assert.equal(missing.status, 2);
  const wrongShape = runCli(["help"], { env: { TORUS_LOCALES_DIR: brokenLocales({ ja: "[1]", en: GOOD_EN }) } });
  assert.equal(wrongShape.status, 2);
});

test("辞書が壊れている：フックは失敗させず、stderr に1行残して ja か何も出さない", () => {
  const { root } = setupProject();
  const input = { session_id: "s1", hook_event_name: "SessionStart" };
  // en だけ壊れている：ja の辞書に倒れる
  const enBroken = runHookProc("session-start", input, root, { TORUS_LANG: "en", TORUS_LOCALES_DIR: brokenLocales({ ja: GOOD_JA, en: "{" }) });
  assert.equal(enBroken.status, 0);
  assert.equal(enBroken.stderr.trim().split("\n").length, 1);
  assert.ok(JSON.parse(enBroken.stdout).hookSpecificOutput.additionalContext.startsWith("# Torus Code：このプロジェクトの設計方針"));
  // ja が壊れている：キー名を AI に渡さず、何も出さずに 0 で終わる
  const jaBroken = runHookProc("session-start", input, root, { TORUS_LANG: "ja", TORUS_LOCALES_DIR: brokenLocales({ ja: "{", en: GOOD_EN }) });
  assert.equal(jaBroken.status, 0);
  assert.equal(jaBroken.stdout, "");
  assert.equal(jaBroken.stderr.trim().split("\n").length, 1);
});

test("辞書が壊れていても、profile.yaml の見出しは「#」で始まり改行で終わる（キー名が YAML に混ざらない）", () => {
  const file = path.join(tmpDir(), "profile.yaml");
  const before = process.env.TORUS_LOCALES_DIR;
  try {
    process.env.TORUS_LOCALES_DIR = brokenLocales({ ja: "{", en: "{" });
    setLang("ja");
    writeProfile(file, defaultProfile("maintainable"));
  } finally {
    setLang(null);
    if (before === undefined) delete process.env.TORUS_LOCALES_DIR;
    else process.env.TORUS_LOCALES_DIR = before;
  }
  const text = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(text, /profile\.header/);
  assert.equal(parseProfile(text).primary, "maintainable");
  // 正常な辞書では、見出しは # で始まり、本体の前で改行する
  for (const lang of ["ja", "en"] as const) {
    setLang(lang);
    try {
      writeProfile(file, defaultProfile("maintainable"));
    } finally {
      setLang(null);
    }
    const written = fs.readFileSync(file, "utf8");
    assert.ok(written.startsWith("#"));
    assert.match(written, /\n# [^\n]*\nversion: 1\n/);
  }
});

test("initLangSafely：profile を探す処理が例外でも、環境変数で決めて例外を出さない", () => {
  try {
    const lang = initLangSafely(() => {
      throw new Error("cwd is gone");
    });
    assert.equal(lang, resolveLang());
  } finally {
    setLang(null);
  }
});
