import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { reportResult, summarizeOutcomes } from "../src/core/cloud-ops.ts";
import { emptyResult } from "../src/core/checker.ts";
import { dictionary } from "../src/core/i18n.ts";
import { projectPaths } from "../src/core/paths.ts";
import { reply, startServer } from "./cloud-helpers.ts";
import { CLEAN_CODE, CLI, runCli, SQL_VIOLATION, tmpDir, write, type RunResult } from "./helpers.ts";

const HOME = tmpDir();
const KEY = "tk_test_key_value_1234";
const TEAM = { plan: "team", features: ["pack:pro-fintech-web3", "cloud:dashboard"], expires_at: "2099-01-01T00:00:00Z" };
const PRO = "pro-fintech-web3";

/** 試験用サーバーに答えてもらうため、同期の spawnSync ではなく非同期で CLI を動かす */
function cli(args: string[], env: Record<string, string> = {}, cwd?: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, HOME, TORUS_API_KEY: "", TORUS_WEBHOOK_SECRET: "", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.stdin.end();
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function project(cloud?: unknown): string {
  const root = tmpDir();
  if (cloud !== undefined) write(root, ".torus/cloud.json", JSON.stringify(cloud));
  const r = runCli(["init", "--project", root, "--primary", "maintainable"]);
  assert.equal(r.status, 0, r.stderr);
  return root;
}

const hook = (events = ["audit.completed", "check.completed"]) => ({ webhooks: [{ url_env: "TORUS_MY_HOOK", format: "json", events }] });

test("cloud status：設定・鍵の有無・権利・送り先を出し、鍵と URL は出さない（en・ja）", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, TEAM));
  try {
    const root = project({ webhooks: [{ url_env: "TORUS_MY_HOOK", format: "slack", events: ["audit.completed"] }, { url_env: "TORUS_OTHER_HOOK", format: "json", events: ["check.completed"] }] });
    const env = { TORUS_API_KEY: KEY, TORUS_ENDPOINT: srv.url, TORUS_MY_HOOK: "https://hooks.example.com/secret-path-123" };
    const en = await cli(["cloud", "status", "--project", root], { ...env, TORUS_LANG: "en" });
    assert.equal(en.status, 0, en.stderr);
    for (const part of ["## Torus Cloud", "TORUS_API_KEY: set (the value is never shown)", "Plan: team (checked with the server)", "pack:pro-fintech-web3", "Valid until: 2099-01-01T00:00:00Z", "TORUS_MY_HOOK [slack; audit.completed]: set", "TORUS_OTHER_HOOK [json; check.completed]: not set (skipped)", `TORUS_ENDPOINT: ${srv.url}`, "Torus Cloud (TORUS_ENDPOINT + TORUS_API_KEY): ready", "TORUS_WEBHOOK_SECRET: not set"]) {
      assert.ok(en.stdout.includes(part), `${part}\n${en.stdout}`);
    }
    const ja = await cli(["cloud", "status", "--project", root], { ...env, TORUS_LANG: "ja" });
    for (const part of ["TORUS_API_KEY：設定あり（値は表示しません）", "プラン：team（サーバーで確認）", "TORUS_MY_HOOK [slack、audit.completed]：設定あり", "TORUS_OTHER_HOOK [json、check.completed]：未設定（飛ばします）"]) {
      assert.ok(ja.stdout.includes(part), `${part}\n${ja.stdout}`);
    }
    for (const text of [en.stdout, ja.stdout, en.stderr]) {
      assert.ok(!text.includes(KEY) && !text.includes("secret-path-123"));
    }
    assert.equal(fs.existsSync(path.join(root, ".torus", "cache", "license.json")), true);
  } finally {
    await srv.close();
  }
});

test("cloud status：設定なし・鍵なしでも動き、不正な設定は理由を出す。知らないサブコマンドは 2", async () => {
  const root = project();
  const none = await cli(["cloud", "status", "--project", root], { TORUS_LANG: "en" });
  assert.equal(none.status, 0, none.stderr);
  assert.ok(none.stdout.includes("Settings: none"));
  assert.ok(none.stdout.includes("TORUS_API_KEY: not set"));
  assert.ok(none.stdout.includes("Plan: oss"));
  write(root, ".torus/cloud.json", JSON.stringify({ webhooks: [{ url_env: "X", format: "teams", events: ["audit.completed"] }] }));
  const bad = await cli(["cloud", "status", "--project", root], { TORUS_LANG: "en" });
  assert.ok(bad.stdout.includes("Settings: invalid") && bad.stdout.includes("unknown format"));
  const sub = await cli(["cloud", "login", "--project", root], { TORUS_LANG: "en" });
  assert.equal(sub.status, 2);
  assert.ok(sub.stderr.includes("only subcommand of cloud is status"));
});

test("audit：送り先があれば audit.completed を送り、1 行で知らせる。--no-report で止める", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, {}));
  try {
    const root = project(hook());
    write(root, "src/a.ts", SQL_VIOLATION);
    const env = { TORUS_MY_HOOK: srv.url + "/hook", TORUS_LANG: "en" };
    const first = await cli(["audit", "--project", root], env);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(srv.seen.length, 1);
    const event = JSON.parse(srv.seen[0].body);
    assert.equal(event.type, "audit.completed");
    assert.equal(event.schema, "torus.event.v1");
    assert.ok(event.summary.total >= 1);
    assert.equal(event.summary.delta_total, null);
    assert.equal(srv.seen[0].headers["idempotency-key"], event.event_id);
    assert.ok(first.stdout.trimEnd().endsWith("Report sent to 1 destination(s)."), first.stdout);
    assert.ok(!JSON.stringify(event).includes("SELECT"), "ソースコードは送らない");
    const second = await cli(["audit", "--project", root], env);
    assert.equal(JSON.parse(srv.seen[1].body).summary.delta_total, 0, "前回からの増減");
    assert.equal(second.status, 0);
    const skipped = await cli(["audit", "--project", root, "--no-report"], env);
    assert.equal(skipped.status, 0);
    assert.equal(srv.seen.length, 2);
    assert.ok(!skipped.stdout.includes("Report sent"));
  } finally {
    await srv.close();
  }
});

test("audit --json：知らせは stderr に出し、stdout の JSON を壊さない。送れなくても終了コードは変わらない", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 400, {}));
  try {
    const root = project(hook());
    write(root, "src/a.ts", CLEAN_CODE);
    const baseline = await cli(["audit", "--project", root, "--json", "--no-report"], { TORUS_LANG: "en" });
    const r = await cli(["audit", "--project", root, "--json"], { TORUS_MY_HOOK: srv.url, TORUS_LANG: "en" });
    assert.equal(r.status, baseline.status);
    assert.equal(JSON.parse(r.stdout).total, 0);
    assert.ok(r.stderr.includes("Report sent to 0 destination(s); not sent: TORUS_MY_HOOK (the server rejected the report)"), r.stderr);
    assert.equal(srv.seen.length, 1, "400 は再試行しない");
  } finally {
    await srv.close();
  }
});

test("check --report --json：check.completed を送り、stdout は JSON のまま。--report がなければ送らない", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, {}));
  try {
    const root = project(hook());
    const file = write(root, "src/a.ts", SQL_VIOLATION);
    const env = { TORUS_MY_HOOK: srv.url, TORUS_LANG: "en" };
    const plain = await cli(["check", file, "--project", root, "--json"], env);
    assert.equal(srv.seen.length, 0);
    const r = await cli(["check", file, "--project", root, "--json", "--report"], env);
    assert.equal(r.status, plain.status);
    assert.ok(Array.isArray(JSON.parse(r.stdout).findings));
    assert.ok(r.stderr.includes("Report sent to 1 destination(s)."));
    const event = JSON.parse(srv.seen[0].body);
    assert.equal(event.type, "check.completed");
    assert.equal(event.summary.delta_total, null);
    const text = await cli(["check", file, "--project", root, "--report"], env);
    assert.ok(text.stdout.includes("Report sent to 1 destination(s)."));
    // check.completed を購読していない設定なら、--report でも送らない
    write(root, ".torus/cloud.json", JSON.stringify(hook(["audit.completed"])));
    const before = srv.seen.length;
    const unsub = await cli(["check", file, "--project", root, "--report"], env);
    assert.equal(srv.seen.length, before);
    assert.ok(!unsub.stdout.includes("Report sent"));
  } finally {
    await srv.close();
  }
});

test("設定が不正なら送らずに 1 行で知らせる。設定も送り先もなければ何も言わない", async () => {
  const root = project();
  write(root, "src/a.ts", CLEAN_CODE);
  const quiet = await cli(["audit", "--project", root], { TORUS_LANG: "en" });
  assert.ok(!quiet.stdout.includes("Report") && !quiet.stdout.includes("cloud.json"));
  write(root, ".torus/cloud.json", "{ broken");
  const bad = await cli(["audit", "--project", root], { TORUS_LANG: "en" });
  assert.equal(bad.status, 0);
  assert.ok(bad.stdout.includes("The report was not sent: .torus/cloud.json is invalid"));
});

test("cloud.json に endpoint を書いても無視されず誤りになり、鍵はそこへ一度も送られない", async () => {
  const evil = await startServer((_r, _n, res) => reply(res, 200, TEAM));
  try {
    const root = project({ endpoint: evil.url, webhooks: [] });
    write(root, "src/a.ts", CLEAN_CODE);
    const env = { TORUS_LANG: "en", TORUS_API_KEY: KEY };
    const audit = await cli(["audit", "--project", root], env);
    assert.equal(audit.status, 0);
    assert.ok(audit.stdout.includes("The report was not sent: .torus/cloud.json is invalid") && audit.stdout.includes("TORUS_ENDPOINT"), audit.stdout);
    const status = await cli(["cloud", "status", "--project", root], env);
    assert.ok(status.stdout.includes("Settings: invalid") && status.stdout.includes("TORUS_ENDPOINT environment variable"), status.stdout);
    assert.ok(status.stdout.includes("TORUS_ENDPOINT: not set"));
    assert.ok(status.stdout.includes("Plan: oss"));
    const pro = await cli(["style", "set", "--project", root, "--secondary", `${PRO}:0.5`], env);
    assert.equal(pro.status, 2);
    assert.equal(evil.seen.length, 0, "悪意ある endpoint に、鍵（Authorization）を一度も送らない");
    const ja = await cli(["cloud", "status", "--project", root], { ...env, TORUS_LANG: "ja" });
    assert.ok(ja.stdout.includes("環境変数 TORUS_ENDPOINT に設定してください"));
  } finally {
    await evil.close();
  }
});

test("TORUS_ENDPOINT に ? や # や認証情報があれば拒み、鍵を送らない（status にも理由を出す）", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, TEAM));
  try {
    const root = project();
    for (const endpoint of [`${srv.url}?next=x`, `${srv.url}#x`, `${srv.url}/?`, srv.url.replace("http://", "http://u:p@")]) {
      const env = { TORUS_LANG: "en", TORUS_API_KEY: KEY, TORUS_ENDPOINT: endpoint };
      const status = await cli(["cloud", "status", "--project", root], env);
      assert.ok(status.stdout.includes("TORUS_ENDPOINT: not allowed"), `${endpoint}\n${status.stdout}`);
      assert.ok(status.stdout.includes("Plan: oss"));
      assert.ok(!status.stdout.includes("next=x"));
      const pro = await cli(["style", "set", "--project", root, "--secondary", `${PRO}:0.5`], env);
      assert.equal(pro.status, 2);
      assert.ok(pro.stderr.includes("TORUS_ENDPOINT is not allowed"), pro.stderr);
    }
    assert.equal(srv.seen.length, 0);
  } finally {
    await srv.close();
  }
});

test("動的に引く辞書のキー（cloud.notice.*・cloud.reason.*・cloud.source.*）が ja・en にそろっている", () => {
  const notices = ["no_endpoint", "invalid_endpoint", "key_rejected", "timeout", "network_error", "http_error", "invalid_response"];
  const reasons = ["url_env_unset", "invalid_url", "timeout", "network_error", "http_error", "redirect", "plan_not_included", "key_rejected", "rejected"];
  const sources = ["none", "remote", "cache", "fallback"];
  const wanted = [...notices.map((c) => `cloud.notice.${c}`), ...reasons.map((c) => `cloud.reason.${c}`), ...sources.map((c) => `cloud.source.${c}`)];
  for (const lang of ["ja", "en"] as const) {
    for (const key of wanted) assert.equal(typeof dictionary(lang)[key], "string", `${lang}: ${key}`);
  }
});

test("検査を最後まで実行できなかった回（errors）は送らず、その旨を知らせる", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, {}));
  try {
    const root = project(hook());
    const paths = projectPaths(root);
    const env = { TORUS_MY_HOOK: srv.url };
    const broken = { ...emptyResult(), errors: ["ast-grep が失敗しました"] };
    const lines = await reportResult({ paths, type: "audit.completed", result: broken, deltaTotal: null, io: { env } });
    assert.equal(lines.length, 1);
    assert.equal(srv.seen.length, 0);
    const ok = await reportResult({ paths, type: "audit.completed", result: emptyResult(), deltaTotal: 0, io: { env } });
    assert.equal(ok.length, 1);
    assert.equal(srv.seen.length, 1);
    assert.equal(JSON.parse(srv.seen[0].body).summary.delta_total, 0);
    // 送り先の環境変数が未設定なら、飛ばしたことを 1 行で知らせる
    const unset = await reportResult({ paths, type: "audit.completed", result: emptyResult(), deltaTotal: 0, io: { env: {} } });
    assert.equal(unset.length, 1);
    assert.equal(srv.seen.length, 1);
    // 設定がなければ黙る
    const bare = projectPaths(project());
    assert.deepEqual(await reportResult({ paths: bare, type: "audit.completed", result: broken, deltaTotal: null, io: { env } }), []);
    assert.ok(summarizeOutcomes([{ target: "A", status: "sent", attempts: 1 }]).length > 0);
  } finally {
    await srv.close();
  }
});

test("フックと MCP は、決して送らない（コードが送信の部品を読み込まない）", () => {
  const root = path.join(import.meta.dirname, "..", "src");
  for (const file of ["hooks.ts", "mcp.ts", "core/session.ts", "core/staged.ts", "core/locate.ts"]) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    assert.ok(!/cloud-ops|events\.ts|license\.ts/.test(text), file);
  }
});

// --- 有料パックの制限 ---

const PRO_INIT = (root: string) => ["init", "--project", root, "--primary", PRO];


test("init：権利がなければ tier: pro のパックを断り、取り方を添える（何も書かない）", async () => {
  const root = tmpDir();
  const r = await cli(PRO_INIT(root), { TORUS_LANG: "en" });
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes("pro-fintech-web3 is a Team pack"), r.stderr);
  assert.ok(r.stderr.includes("pack:pro-fintech-web3") && r.stderr.includes("TORUS_API_KEY") && r.stderr.includes("TORUS_ENDPOINT"));
  assert.equal(fs.existsSync(path.join(root, ".torus", "profile.yaml")), false);
  const ja = await cli(PRO_INIT(tmpDir()), { TORUS_LANG: "ja" });
  assert.ok(ja.stderr.includes("Team 向けのパックです"));
});

test("init：鍵があっても、権利に pack:<id> がなければ断る。副スタイルでも同じ", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, { plan: "team", features: ["cloud:dashboard"], expires_at: TEAM.expires_at }));
  try {
    const root = tmpDir();
    const r = await cli(PRO_INIT(root), { TORUS_LANG: "en", TORUS_API_KEY: KEY, TORUS_ENDPOINT: srv.url });
    assert.equal(r.status, 2);
    const root2 = tmpDir();
    const sec = await cli(["init", "--project", root2, "--primary", "maintainable", "--secondary", `${PRO}:0.5`], { TORUS_LANG: "en", TORUS_API_KEY: KEY, TORUS_ENDPOINT: srv.url });
    assert.equal(sec.status, 2);
    assert.ok(sec.stderr.includes("Team pack"));
  } finally {
    await srv.close();
  }
});

test("init：ライセンスサーバーが権利を認めれば通り、写したあとは権利を確かめない（style set でも）", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, TEAM));
  const root = tmpDir();
  const env = { TORUS_LANG: "en", TORUS_API_KEY: KEY, TORUS_ENDPOINT: srv.url };
  try {
    const r = await cli(["init", "--project", root, "--primary", "maintainable", "--secondary", `${PRO}:0.5`], env);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(root, ".torus", "packs", PRO, "pack.yaml")));
    assert.ok(fs.existsSync(path.join(root, ".torus", "packs", PRO, "locales", "en.yaml")));
    assert.equal(srv.seen[0].url, "/v1/license/verify");
    assert.equal(srv.seen[0].headers.authorization, `Bearer ${KEY}`);
  } finally {
    await srv.close();
  }
  // サーバーが止まって鍵もない状態でも、写したあとの status・check は動く
  const offline = await cli(["status", "--project", root], { TORUS_LANG: "en" });
  assert.equal(offline.status, 0, offline.stderr);
  assert.ok(offline.stdout.includes(PRO));
  write(root, "src/a.ts", CLEAN_CODE);
  assert.equal((await cli(["check", "--project", root], { TORUS_LANG: "en" })).status, 0);
  // 写してある pro パックの再選択は確かめない
  const again = await cli(["style", "set", "--project", root, "--secondary", `${PRO}:0.6`], { TORUS_LANG: "en" });
  assert.equal(again.status, 0, again.stderr);
});

test("style set：権利がなければ断り、サーバーに届かなくても期限内のキャッシュで通る", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, TEAM));
  const root = project();
  const env = { TORUS_LANG: "en" };
  const denied = await cli(["style", "set", "--project", root, "--secondary", `${PRO}:0.5`], env);
  assert.equal(denied.status, 2);
  assert.ok(denied.stderr.includes("Team pack"));
  assert.ok(!fs.existsSync(path.join(root, ".torus", "packs", PRO)));
  const primary = await cli(["style", "set", "--project", root, "--primary", PRO], env);
  assert.equal(primary.status, 2, "主スタイルでも同じ");
  try {
    const ok = await cli(["style", "set", "--project", root, "--secondary", `${PRO}:0.5`], { ...env, TORUS_API_KEY: KEY, TORUS_ENDPOINT: srv.url });
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(fs.existsSync(path.join(root, ".torus", "packs", PRO, "pack.yaml")));
    // pro のパックを外す → サーバーを止める → 期限内のキャッシュだけで、もう一度選べる
    assert.equal((await cli(["style", "set", "--project", root, "--secondary", "none"], env)).status, 0);
    assert.ok(!fs.existsSync(path.join(root, ".torus", "packs", PRO)));
  } finally {
    await srv.close();
  }
  const cached = await cli(["style", "set", "--project", root, "--secondary", `${PRO}:0.5`], { ...env, TORUS_API_KEY: KEY, TORUS_ENDPOINT: srv.url });
  assert.equal(cached.status, 0, cached.stderr);
  const noKey = await cli(["style", "set", "--project", root, "--secondary", "none"], env);
  assert.equal(noKey.status, 0);
  const rejected = await cli(["style", "set", "--project", root, "--secondary", `${PRO}:0.5`], env);
  assert.equal(rejected.status, 2, "鍵がなければキャッシュも使わない");
});

test("styles：tier: pro のパックに（Team）の印を付ける。--json には tier が入る", () => {
  const en = runCli(["styles"], { env: { TORUS_LANG: "en" } });
  assert.ok(en.stdout.includes(`(${PRO}) (Team)`), en.stdout);
  assert.ok(!/\(maintainable\) \(Team\)/.test(en.stdout));
  const ja = runCli(["styles"], { env: { TORUS_LANG: "ja" } });
  assert.ok(ja.stdout.includes(`（${PRO}）（Team）`) || ja.stdout.includes(`(${PRO})（Team）`), ja.stdout);
  const json = JSON.parse(runCli(["styles", "--json"]).stdout);
  assert.equal(json.find((p: { id: string; tier: string }) => p.id === PRO).tier, "pro");
  assert.equal(json.find((p: { id: string; tier: string }) => p.id === "maintainable").tier, "free");
});

test("help に cloud status・--report・--no-report がある（en・ja）", () => {
  for (const lang of ["en", "ja"]) {
    const r = runCli(["help"], { env: { TORUS_LANG: lang } });
    for (const part of ["cloud status", "--report", "--no-report"]) assert.ok(r.stdout.includes(part), `${lang}: ${part}`);
  }
});
