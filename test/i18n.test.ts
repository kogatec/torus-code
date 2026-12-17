import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { currentLanguage, resolveLanguage, t, withLanguage } from "../src/core/i18n.ts";
import { displayNotice } from "../src/core/notices.ts";
import { git, runCli, setupProject, tmpDir, write } from "./helpers.ts";

const host = { LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8", LC_MESSAGES: "ja_JP.UTF-8", TORUS_LANG: undefined };
const advisory = "/** Formats a display label. */\nexport function display(label: any): string { return String(label); }\n";
const corrected = "/** Formats a display label. */\nexport function display(label: string): string { return label; }\n";
const run = (root: string, args: string[], lang?: "en" | "ja", input?: string) => runCli(args, {
  cwd: root, input, env: { ...host, TORUS_LANG: lang, CLAUDE_PROJECT_DIR: root },
});
const project = () => setupProject({ primary: "maintainable", secondary: [] });

test("English on a Japanese host; explicit language overrides the product environment", async () => {
  const root = tmpDir();
  assert.equal(resolveLanguage(host), "en");
  assert.equal(resolveLanguage({ TORUS_LANG: "ja" }), "ja");
  assert.equal(resolveLanguage({ TORUS_LANG: "ja_JP" }), "en");
  assert.match(run(root, ["help"]).stdout, /Usage: torus/);
  assert.match(run(root, ["help"], "ja").stdout, /使い方：torus/);
  assert.match(run(root, ["--lang", "ja", "help"], "en").stdout, /使い方：torus/);
  assert.match(run(root, ["help", "--lang=en"], "ja").stdout, /Usage: torus/);
  const unknown = run(root, ["--lang", "ja", "unknown"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /エラー：不明なコマンド/);
  for (const args of [["--lang", "xx", "help"], ["help", "--lang"], ["--lang=ja", "help", "--lang=en"]]) {
    assert.equal(run(root, args).status, 2);
    assert.match(run(root, args).stderr, /--lang/);
  }
  assert.deepEqual(await Promise.all([
    withLanguage("ja", async () => { await Promise.resolve(); return currentLanguage(); }),
    withLanguage("en", async () => { await Promise.resolve(); return currentLanguage(); }),
  ]), ["ja", "en"]);
});

test("CLI findings and reports localize; JSON, exit codes and settings do not", () => {
  const { root, paths } = project();
  write(root, "src/example.ts", advisory);
  const args = ["check", "src/example.ts", "--fail-on", "warning"];
  const en = run(root, args), ja = run(root, args, "ja");
  assert.equal(en.status, 1, en.stderr);
  assert.equal(ja.status, 1, ja.stderr);
  assert.match(en.stdout, /warning \[MNT-TYPE-006\] Uses any/);
  assert.match(ja.stdout, /warning \[MNT-TYPE-006\] any を使っています/);
  for (const cmd of [[...args, "--json"], ["principles", "--json"], ["styles", "--json"]]) {
    const a = run(root, cmd), b = run(root, cmd, "ja");
    assert.doesNotThrow(() => JSON.parse(a.stdout));
    assert.deepEqual(a, b);
  }
  assert.equal(run(root, ["check", "src/example.ts"]).status, 0);
  assert.match(run(root, ["explain", "MNT-TYPE-006"]).stdout, /### Rationale/);
  assert.match(run(root, ["explain", "MNT-TYPE-006"], "ja").stdout, /### 理由/);
  assert.match(run(root, ["status"]).stdout, /Primary style: Maintainability/);
  assert.match(run(root, ["audit"]).stdout, /Audit results \(\d+ files\)/);
  assert.match(run(root, ["audit"], "ja").stdout, /全体：\d+ → \d+（[-+\d]+）/);
  assert.doesNotMatch(run(root, ["audit"]).stdout, /\{(?:files|from|to|severities)\}/);
  const file = path.join(paths.packsDir, "maintainable/rules/MNT-TYPE-006.yml");
  const original = fs.readFileSync(file, "utf8");
  const edited = original.replace("any を使っています", "社内専用の型メモ");
  fs.writeFileSync(file, edited);
  assert.match(run(root, args).stdout, /社内専用の型メモ/);
  assert.equal(fs.readFileSync(file, "utf8"), edited);
  assert.equal(withLanguage("en", () => displayNotice("社内メモ")), "社内メモ");
  write(root, "src/example.ts", corrected);
  assert.match(run(root, ["check", "src/example.ts"]).stdout, /^No findings\. Files checked: 1\n?$/);
  write(root, "src/other.ts", corrected);
  assert.match(run(root, ["check", "src/example.ts", "src/other.ts"]).stdout, /^No findings\. Files checked: 2\n?$/);
});

test("Hook notices, block/recheck and failure guidance keep the same decisions and fields", () => {
  const { root, paths } = project();
  const hook = (event: string, payload: object, lang?: "en" | "ja") => {
    const r = run(root, ["hook", event], lang, JSON.stringify({ cwd: root, ...payload }));
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  const en = hook("session-start", { session_id: "en" });
  const ja = hook("session-start", { session_id: "ja" }, "ja");
  assert.equal(en.hookSpecificOutput.hookEventName, ja.hookSpecificOutput.hookEventName);
  assert.match(en.hookSpecificOutput.additionalContext, /Maintainability/);
  assert.match(ja.hookSpecificOutput.additionalContext, /保守/);
  const ask = { prompt: "Add a safe greeting" };
  assert.match(hook("user-prompt-submit", ask).hookSpecificOutput.additionalContext, /existing design/i);
  assert.match(hook("user-prompt-submit", ask, "ja").hookSpecificOutput.additionalContext, /既存の設計/);
  // In this disposable copy only: use a harmless type-style rule to exercise a block.
  const principle = path.join(paths.packsDir, "maintainable/principles/MNT-TYPE-006.yaml");
  fs.writeFileSync(principle, fs.readFileSync(principle, "utf8").replace(/^level: .+$/m, "level: mandatory"));
  const rules = path.join(paths.packsDir, "maintainable/rules/MNT-TYPE-006.yml");
  fs.writeFileSync(rules, fs.readFileSync(rules, "utf8").replaceAll("severity: warning", "severity: error"));
  const target = path.join(root, "src", "example.ts");
  for (const lang of ["en", "ja"] as const) {
    write(root, "src/example.ts", corrected);
    const edit = { session_id: lang, tool_name: "Write", tool_input: { file_path: target, content: advisory } };
    hook("pre-tool-use", edit, lang);
    write(root, "src/example.ts", advisory);
    const post = hook("post-tool-use", edit, lang);
    assert.equal(post?.decision, "block");
    assert.deepEqual(Object.keys(post).sort(), ["decision", "reason"]);
    assert.match(post.reason, lang === "en" ? /Fix it before moving on.*Uses any.*type guard/s : /直してから先に進んでください.*any を使っています.*型ガード/s);
    assert.equal(hook("stop", { session_id: lang }, lang)?.decision, "block");
    write(root, "src/example.ts", corrected);
    assert.equal(hook("post-tool-use", { ...edit, tool_input: { file_path: target, content: corrected } }, lang), null);
    assert.equal(hook("stop", { session_id: lang }, lang), null);
  }
  write(root, ".torus/profile.yaml", "secondary: []\n");
  assert.match(hook("session-start", {}).hookSpecificOutput.additionalContext, /automatic checks are stopped.*primary .* is missing/s);
  assert.match(hook("session-start", {}, "ja").hookSpecificOutput.additionalContext, /自動検査が止まっています.*主スタイル/s);
});

test("MCP keeps tool names, schemas and JSON-RPC errors while localizing human text", () => {
  const { root } = project();
  write(root, "src/example.ts", advisory);
  const req = [
    { method: "initialize" }, { method: "tools/list" },
    { method: "tools/call", params: { name: "torus_check", arguments: { paths: ["src/example.ts"] } } },
    { method: "tools/call", params: { name: "unknown" } }, { method: "unknown" },
  ].map((v, i) => JSON.stringify({ jsonrpc: "2.0", id: i, ...v })).join("\n") + "\n";
  const result = (args: string[]) => {
    const raw = run(root, args, undefined, req);
    assert.equal(raw.status, 0, raw.stderr);
    return raw.stdout.trim().split("\n").map((line) => JSON.parse(line));
  };
  const en = result(["mcp"]), ja = result(["mcp", "--lang=ja"]);
  const shape = (v: unknown) => JSON.parse(JSON.stringify(v, (k, value) => k === "description" ? undefined : value));
  assert.deepEqual(en[0], ja[0]);
  assert.deepEqual(shape(en[1]), shape(ja[1]));
  assert.match(en[1].result.tools[1].description, /static check/);
  assert.match(ja[1].result.tools[1].description, /静的検査/);
  assert.match(en[2].result.content[0].text, /Uses any/);
  assert.match(ja[2].result.content[0].text, /any を使っています/);
  assert.equal(en[3].result.isError, true);
  assert.equal(ja[3].result.isError, true);
  assert.match(en[3].result.content[0].text, /Unknown tool/);
  assert.match(ja[3].result.content[0].text, /不明なツール/);
  assert.deepEqual(en[4], ja[4]);
});

test("Export keeps user material, the manual check and existing Git check arguments", () => {
  const { root } = project();
  git(root, "init", "-q");
  write(root, "AGENTS.md", "# Project-owned text\n");
  const exp = (mode: string, lang: "en" | "ja") => {
    const r = run(root, ["export", mode, "--lang", lang]);
    assert.equal(r.status, 0, r.stderr);
  };
  exp("agents-md", "en");
  assert.match(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8"), /Project-owned text.*torus check --changed/s);
  exp("agents-md", "ja");
  assert.equal(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8").match(/torus-code:begin/g)?.length, 1);
  for (const lang of ["en", "ja"] as const) {
    exp("git-hook", lang);
    const line = fs.readFileSync(path.join(root, ".git/hooks/pre-commit"), "utf8");
    assert.ok(line.includes("--lang " + lang + " check"));
    assert.match(line, /--diff HEAD --fail-on blocking/);
  }
});

test("English and Japanese catalog placeholders agree, with no new product commands", () => {
  const read = (lang: "en" | "ja"): Record<string, string | string[]> =>
    JSON.parse(fs.readFileSync(new URL("../locales/" + lang + ".json", import.meta.url), "utf8"));
  const en = read("en"), ja = read("ja");
  const slots = (v: string | string[]) => [...(Array.isArray(v) ? v.join("\n") : v).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  assert.deepEqual(Object.keys(en), Object.keys(ja));
  for (const key of Object.keys(en)) assert.deepEqual(slots(en[key]), slots(ja[key]), key);
  assert.doesNotMatch(withLanguage("en", () => t("cli.usage")), /Cloud|--staged|\battack\b/);
});
