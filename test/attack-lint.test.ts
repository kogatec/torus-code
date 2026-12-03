import assert from "node:assert/strict";
import { test } from "node:test";
import { lintAttackSource } from "../src/core/attack/lint.ts";

const codes = (src: string): string[] => [...new Set(lintAttackSource(src).map((i) => i.code))];

test("雛形のような、素直なテストは通る", () => {
  const src = [
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    'import { charge } from "../../../src/payment/charge.ts";',
    'test("baseline: ok", async () => { assert.equal(process.env.TORUS_ATTACK, "1"); });',
    'test("attack: local", async () => { await fetch("http://127.0.0.1:9/x"); });',
  ].join("\n");
  assert.deepEqual(lintAttackSource(src), []);
});

test("プロセスの起動・環境変数・.env・設定ファイルの読み込みは拒否", () => {
  assert.deepEqual(codes('import cp from "node:child_process";'), ["process-spawn"]);
  assert.deepEqual(codes("import subprocess\nos.system('x')"), ["process-spawn"]);
  assert.deepEqual(codes("const k = process.env.API_KEY;"), ["env-read"]);
  assert.deepEqual(codes('const e = process["env"];'), ["env-read"]);
  assert.deepEqual(codes("import os\nx = os.environ['A']"), ["env-read"]);
  assert.deepEqual(codes('dotenv.config({ path: ".env" });'), ["env-file"]);
  assert.ok(codes('fs.readFileSync("config/app.json", "utf8")').includes("config-read"));
});

test("外部の URL は拒否、localhost 系は許可", () => {
  assert.deepEqual(codes('fetch("https://api.example.com/x")'), ["external-url"]);
  assert.deepEqual(codes("fetch(`http://${host}/x`)"), ["external-url"]);
  assert.deepEqual(codes('fetch("http://localhost:3000/x"); fetch("http://[::1]/y")'), []);
});

test("削除・書き込みは、一時フォルダの中だと分かるものだけ許可", () => {
  assert.deepEqual(codes('fs.rmSync("src/a.ts")'), ["fs-delete"]);
  assert.deepEqual(codes('fs.rmSync(path.join(os.tmpdir(), "x"), { recursive: true })'), []);
  assert.deepEqual(codes('fs.writeFileSync(".torus/profile.yaml", "x")'), ["fs-write"]);
  assert.deepEqual(codes('fs.writeFileSync(path.join(os.tmpdir(), "a"), "x")'), []);
  assert.deepEqual(codes("import shutil\nshutil.rmtree(p)"), ["fs-delete"]);
  assert.deepEqual(codes("shutil.rmtree(tmp_path / 'a')"), []);
  assert.deepEqual(codes('open("out.txt", "w")'), ["fs-write"]);
  assert.deepEqual(codes('open(tmp_path / "out.txt", "w")'), []);
  assert.deepEqual(codes('open("in.txt", "r")'), []);
});

test("eval・Function・組み立てた import は拒否。文字列リテラルの import は許可", () => {
  assert.deepEqual(codes("eval(x)"), ["dynamic-code"]);
  assert.deepEqual(codes("new Function('return 1')()"), ["dynamic-code"]);
  assert.deepEqual(codes('await import("child_" + "process")'), ["dynamic-code"]);
  assert.deepEqual(codes('const m = await import("../../../src/a.ts");'), []);
});

test("大きすぎるテストは拒否し、理由は行番号つきの文", () => {
  assert.deepEqual(codes("// " + "a".repeat(70 * 1024)), ["too-large"]);
  const issues = lintAttackSource("const a = 1;\nconst k = process.env.X;\n");
  assert.equal(issues[0].line, 2);
  assert.match(issues[0].message, /L2/);
});
