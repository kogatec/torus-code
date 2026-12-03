import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { parse } from "yaml";
import { escapeData, escapeProperty, evaluate, GateInputError, parseCheckJson, resolveLang, run, type CheckJson, type GateFinding } from "../gate.ts";

function finding(over: Partial<GateFinding> = {}): GateFinding {
  return { ruleId: "r1", principle: "SEC-IV-001", severity: "error", blocking: true, file: "src/a.ts", line: 3, message: "msg", ...over };
}
function result(over: Partial<CheckJson> = {}): CheckJson {
  return { findings: [], waived: [], invalidAllows: [], errors: [], notes: [], ...over };
}

test("指摘がなければ通る", () => {
  const r = evaluate(result());
  assert.equal(r.ok, true);
  assert.deepEqual(r.annotations, []);
});

test("必須の指摘があれば失敗し、error 注釈が出る", () => {
  const r = evaluate(result({ findings: [finding()] }));
  assert.equal(r.ok, false);
  assert.match(r.annotations[0], /^::error file=src\/a\.ts,line=3,title=SEC-IV-001 r1::msg$/);
});

test("必須でない指摘は既定では通り、warning 注釈になる", () => {
  const r = evaluate(result({ findings: [finding({ blocking: false })] }));
  assert.equal(r.ok, true);
  assert.match(r.annotations[0], /^::warning /);
});

test("fail-on any は必須でない指摘でも失敗する", () => {
  assert.equal(evaluate(result({ findings: [finding({ blocking: false })] }), "any").ok, false);
});

test("fail-on none でも errors と理由のない torus-allow は失敗する", () => {
  assert.equal(evaluate(result({ findings: [finding()] }), "none").ok, true);
  assert.equal(evaluate(result({ errors: ["x"] }), "none").ok, false);
  assert.equal(evaluate(result({ invalidAllows: [finding()] }), "none").ok, false);
});

test("errors があれば指摘ゼロでも失敗する", () => {
  const r = evaluate(result({ errors: ["ast-grep が見つかりません"] }));
  assert.equal(r.ok, false);
  assert.match(r.annotations[0], /^::error title=/);
});

test("理由のない torus-allow は失敗し、注釈に出る", () => {
  const r = evaluate(result({ invalidAllows: [finding({ message: "no reason" })] }));
  assert.equal(r.ok, false);
  assert.ok(r.annotations.some((a) => a.includes("torus-allow without a reason")));
});

test("理由つきの torus-allow（waived）だけなら通る", () => {
  const r = evaluate(result({ waived: [{ finding: finding(), reason: "仕様" }] }));
  assert.equal(r.ok, true);
});

test("注釈のエスケープ: データと属性値", () => {
  assert.equal(escapeData("a%b\nc\r"), "a%25b%0Ac%0D");
  assert.equal(escapeProperty("a:b,c\n"), "a%3Ab%2Cc%0A");
  const r = evaluate(result({ findings: [finding({ file: "a,b:c.ts", message: "l1\nl2 100%" })] }));
  assert.equal(r.annotations[0], "::error file=a%2Cb%3Ac.ts,line=3,title=SEC-IV-001 r1::l1%0Al2 100%25");
});

test("要約の Markdown は表のセルの | と改行を壊さない", () => {
  const r = evaluate(result({ findings: [finding({ message: "a|b\nc" })] }));
  assert.ok(r.summary.includes("a\\|b c"));
  assert.ok(r.summary.includes("❌ failed"));
});

test("parseCheckJson: 壊れた JSON と形の違いは GateInputError", () => {
  assert.throws(() => parseCheckJson("not json"), GateInputError);
  assert.throws(() => parseCheckJson("[]"), GateInputError);
  assert.throws(() => parseCheckJson(JSON.stringify({ findings: 1 })), GateInputError);
});

test("run: ファイルを読み、要約をファイルに追記し、終了コードを返す", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-"));
  const input = path.join(dir, "check.json");
  const summary = path.join(dir, "summary.md");
  fs.writeFileSync(input, JSON.stringify(result({ findings: [finding()] })));
  const lines: string[] = [];
  const code = run([input], { GITHUB_STEP_SUMMARY: summary }, (s) => lines.push(s));
  assert.equal(code, 1);
  assert.equal(lines.length, 1);
  assert.match(fs.readFileSync(summary, "utf8"), /Torus Code/);
});

test("run: 結果ファイルがなければ失敗（検査できていない）", () => {
  const lines: string[] = [];
  const code = run(["/nonexistent/check.json"], {}, (s) => lines.push(s));
  assert.equal(code, 1);
  assert.match(lines[0], /^::error /);
});

test("run: 不正な fail-on は例外", () => {
  assert.throws(() => run(["x.json", "--fail-on", "bogus"], {}, () => {}), GateInputError);
});

test("言語: 既定は en、TORUS_LANG が最優先（ja|en 以外は無視）", () => {
  assert.equal(resolveLang({}), "en");
  assert.equal(resolveLang({ TORUS_LANG: "ja" }), "ja");
  assert.equal(resolveLang({ TORUS_LANG: "en", LANG: "ja_JP.UTF-8" }), "en");
  assert.equal(resolveLang({ TORUS_LANG: "fr", LANG: "ja_JP.UTF-8" }), "ja");
  assert.equal(resolveLang({ TORUS_LANG: "fr" }), "en");
});

test("言語: LC_ALL → LC_MESSAGES → LANG の順。ja で始まれば ja、他の空でない値は en", () => {
  assert.equal(resolveLang({ LC_ALL: "ja_JP.UTF-8", LANG: "en_US.UTF-8" }), "ja");
  assert.equal(resolveLang({ LC_ALL: "en_US.UTF-8", LC_MESSAGES: "ja_JP", LANG: "ja_JP" }), "en");
  assert.equal(resolveLang({ LC_ALL: "", LC_MESSAGES: "ja_JP.UTF-8" }), "ja");
  assert.equal(resolveLang({ LANG: "ja_JP.UTF-8" }), "ja");
  assert.equal(resolveLang({ LANG: "C" }), "en");
});

test("出力: en と ja の要約・理由・注釈タイトルが切り替わる", () => {
  const input = result({ findings: [finding()], invalidAllows: [finding({ line: 9 })], errors: ["boom"] });
  const en = evaluate(input, "blocking", "en");
  assert.ok(en.summary.includes("❌ failed"));
  assert.ok(en.summary.includes("| Blocking | Principle | Location | Message |"));
  assert.ok(en.reasons.some((x) => x.includes("could not run to completion")));
  assert.ok(en.annotations.some((a) => a.startsWith("::error title=Torus Code check error::boom")));
  assert.ok(en.annotations.some((a) => a.includes("torus-allow without a reason")));
  const ja = evaluate(input, "blocking", "ja");
  assert.ok(ja.summary.includes("❌ 失敗"));
  assert.ok(ja.summary.includes("| 必須 | 原則 | 場所 | 内容 |"));
  assert.ok(ja.reasons.some((x) => x.includes("検査を最後まで実行できませんでした")));
  assert.ok(ja.annotations.some((a) => a.includes("理由のない torus-allow")));
  assert.equal(evaluate(result(), "blocking", "en").summary.includes("✅ passed"), true);
  assert.equal(evaluate(result(), "blocking", "ja").summary.includes("✅ 通過"), true);
});

test("run: TORUS_LANG で要約と読み込みエラーの言語が変わる", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-lang-"));
  const summary = path.join(dir, "s.md");
  const lines: string[] = [];
  assert.equal(run(["/nonexistent/x.json"], { GITHUB_STEP_SUMMARY: summary }, (s) => lines.push(s)), 1);
  assert.match(lines[0], /Cannot read the check result/);
  assert.match(fs.readFileSync(summary, "utf8"), /❌ failed/);
  const jaLines: string[] = [];
  run(["/nonexistent/x.json"], { TORUS_LANG: "ja" }, (s) => jaLines.push(s));
  assert.match(jaLines[0], /検査の結果を読めません/);
  assert.throws(() => run(["x.json", "--fail-on", "bogus"], { TORUS_LANG: "ja" }, () => {}), /blocking \/ any \/ none のどれか/);
});

test("parseCheckJson: エラーメッセージも言語で変わる", () => {
  assert.throws(() => parseCheckJson("x", "en"), /not valid JSON/);
  assert.throws(() => parseCheckJson("x", "ja"), /JSON として読めません/);
});

test("形の検証: blocking は boolean、文字列欄は文字列、line は 1 以上の整数。違えば GateInputError", () => {
  const bad = [{ blocking: "true" }, { principle: 1 }, { file: null }, { message: undefined }, { line: 0 }, { line: 1.5 }, { line: "3" }];
  for (const over of bad) {
    const json = JSON.stringify(result({ findings: [{ ...finding(), ...over } as GateFinding] }));
    assert.throws(() => parseCheckJson(json), GateInputError, JSON.stringify(over));
  }
  assert.equal(parseCheckJson(JSON.stringify(result({ findings: [finding()] }))).findings.length, 1);
});

test("理由つきの torus-allow は Step Summary に一覧され、warning の注釈が出る", () => {
  const r = evaluate(result({ waived: [{ finding: finding({ principle: "SEC-IV-001", file: "a|b.ts", line: 7 }), reason: "legacy API" }] }));
  assert.equal(r.ok, true);
  assert.ok(r.summary.includes("Waived with `torus-allow`"));
  assert.ok(r.summary.includes("| SEC-IV-001 | a\\|b.ts:7 | legacy API |"));
  assert.ok(r.annotations.some((a) => a.startsWith("::warning file=a|b.ts,line=7,title=") && a.endsWith("::legacy API")));
});

// --- 入口ファイル gate-main.ts（パスの空白・シンボリックリンクでも判定が実行される） ---
const mainFile = path.resolve(import.meta.dirname, "..", "gate-main.ts");

function runMain(entry: string, input: string): { status: number | null; stdout: string } {
  const r = spawnSync(process.execPath, [entry, input], { encoding: "utf8", env: { ...process.env, TORUS_LANG: "en" } });
  return { status: r.status, stdout: r.stdout };
}

test("gate-main: 空白入りのパスでも、必須の指摘があれば失敗する", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate main "));
  const spaced = path.join(dir, "my gate");
  fs.mkdirSync(spaced);
  for (const f of ["gate.ts", "gate-main.ts"]) fs.copyFileSync(path.resolve(import.meta.dirname, "..", f), path.join(spaced, f));
  const input = path.join(dir, "check result.json");
  fs.writeFileSync(input, JSON.stringify(result({ findings: [finding()] })));
  const r = runMain(path.join(spaced, "gate-main.ts"), input);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error /);
});

test("gate-main: シンボリックリンク経由でも失敗する。指摘がなければ 0", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-link-"));
  const link = path.join(dir, "link.ts");
  fs.symlinkSync(mainFile, link);
  const bad = path.join(dir, "bad.json");
  const good = path.join(dir, "good.json");
  fs.writeFileSync(bad, JSON.stringify(result({ findings: [finding()] })));
  fs.writeFileSync(good, JSON.stringify(result()));
  assert.equal(runMain(link, bad).status, 1);
  assert.equal(runMain(link, good).status, 0);
});

test("gate-main: 入力がなければ失敗（何も判定せずに通らない）", () => {
  assert.equal(runMain(mainFile, "/nonexistent/x.json").status, 1);
});

// --- action.yml / workflow-example.yml の形（yaml を strict に読む） ---
type Yaml = Record<string, any>;
function loadYaml(name: string): Yaml {
  return parse(fs.readFileSync(path.resolve(import.meta.dirname, "..", name), "utf8"), { strict: true }) as Yaml;
}
const SHA_USE = /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}$/;

test("action.yml: strict に読め、inputs と steps の形が正しい", () => {
  const a = loadYaml("action.yml");
  assert.equal(a.runs.using, "composite");
  for (const k of ["mode", "base-sha", "torus-ref", "torus-repository", "torus-token", "fail-on", "lang", "report", "api-key", "endpoint", "node-version"]) {
    assert.ok(k in a.inputs, `input ${k}`);
    assert.equal(typeof a.inputs[k].description, "string");
  }
  assert.equal(a.inputs.lang.default, "en");
  assert.equal(a.inputs["torus-ref"].required, true);
  assert.equal(a.inputs.mode.default, "gate");
  assert.equal(a.inputs.report.default, "false");
  for (const step of a.runs.steps as Yaml[]) {
    assert.ok(step.uses || step.run, "step に uses か run がある");
    if (step.run) assert.equal(step.shell, "bash");
    if (step.uses) assert.match(step.uses.split(" ")[0], SHA_USE, "SHA で固定");
    if (step.run) assert.ok(!/\$\{\{/.test(step.run), "run に式を直接埋め込まない");
  }
  const text = JSON.stringify(a.runs.steps);
  assert.ok(text.includes("gate-main.ts"));
  assert.ok(text.includes("GITHUB_ACTION_PATH"));
  assert.ok(text.includes("--torus-dir"));
  assert.ok(text.includes("git archive"));
  assert.ok(text.includes("git fetch --no-tags --depth=1"));
  const envs = (a.runs.steps as Yaml[]).filter((s) => s.env).map((s) => s.env);
  assert.ok(envs.every((e) => !("TORUS_LANG" in e) || e.TORUS_LANG === "${{ inputs.lang }}"));
  assert.ok(envs.some((e) => e.TORUS_API_KEY === "${{ inputs.api-key }}"));
  const endpointEnvs = envs.filter((e) => "TORUS_ENDPOINT" in e);
  assert.equal(endpointEnvs.length, 2); // check（report）と audit
  assert.ok(endpointEnvs.every((e) => e.TORUS_ENDPOINT === "${{ inputs.endpoint }}"));
});

test("workflow-example.yml: strict に読め、permissions は contents: read だけ、Action は SHA 固定", () => {
  const w = loadYaml("workflow-example.yml");
  assert.deepEqual(w.permissions, { contents: "read" });
  assert.ok("pull_request" in w.on);
  const jobs = Object.values(w.jobs) as Yaml[];
  assert.ok(jobs.length >= 2);
  for (const job of jobs) {
    for (const step of job.steps as Yaml[]) {
      assert.ok(step.uses);
      const [ref] = step.uses.split(" ");
      if (ref.startsWith("actions/")) assert.match(ref, SHA_USE);
    }
  }
  assert.equal(w.jobs["torus-audit"].steps[1].with.mode, "audit");
});
