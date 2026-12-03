import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { hasFeature, packFeature, resolveEntitlements, sha256Hex, type LicenseDeps } from "../src/core/license.ts";
import { reply, startServer } from "./cloud-helpers.ts";
import { tmpDir } from "./helpers.ts";

const KEY = "tk_live_super_secret_value";
const OTHER_KEY = "tk_live_another_value";
const NOW = new Date("2026-12-01T00:00:00Z");
const TEAM = { plan: "team", features: ["pack:pro-fintech-web3", "cloud:dashboard"], expires_at: "2026-12-31T00:00:00Z" };

function deps(endpoint: string | null, over: Partial<LicenseDeps> = {}): LicenseDeps {
  return {
    env: { TORUS_API_KEY: KEY },
    fetch,
    now: () => NOW,
    cacheFile: path.join(tmpDir(), ".torus", "cache", "license.json"),
    endpoint,
    toolVersion: "0.6.0",
    ...over,
  };
}

test("鍵がなければ oss（通信しない）", async () => {
  const d = deps("http://127.0.0.1:1", { env: {}, fetch: () => assert.fail("通信してはいけない") });
  assert.deepEqual(await resolveEntitlements(d), { plan: "oss", features: [], source: "none" });
});

test("鍵があって endpoint がなければ oss と理由コード", async () => {
  const r = await resolveEntitlements(deps(null, { fetch: () => assert.fail("通信してはいけない") }));
  assert.deepEqual(r, { plan: "oss", features: [], source: "none", notice: "no_endpoint" });
});

test("検証に成功すると権利を返し、キャッシュには鍵そのものでなく sha256 だけを書く", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, TEAM));
  try {
    const d = deps(srv.url + "/");
    const r = await resolveEntitlements(d);
    assert.equal(r.source, "remote");
    assert.equal(r.plan, "team");
    assert.ok(hasFeature(r, packFeature("pro-fintech-web3")));
    assert.equal(srv.seen[0].method, "POST");
    assert.equal(srv.seen[0].url, "/v1/license/verify");
    assert.equal(srv.seen[0].headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(JSON.parse(srv.seen[0].body), { tool_version: "0.6.0" });
    const cacheText = fs.readFileSync(d.cacheFile, "utf8");
    assert.ok(!cacheText.includes(KEY));
    assert.equal(JSON.parse(cacheText).key_sha256, sha256Hex(KEY));
    assert.equal(fs.statSync(d.cacheFile).mode & 0o077, 0, "鍵のハッシュを他のユーザーに読ませない");
  } finally {
    await srv.close();
  }
});

test("届かないときは、期限内のキャッシュを使う（再試行はしない）", async () => {
  const ok = await startServer((_r, _n, res) => reply(res, 200, TEAM));
  const d = deps(ok.url);
  await resolveEntitlements(d);
  await ok.close();
  const down = await startServer((_r, _n, res) => reply(res, 503, {}));
  try {
    const r = await resolveEntitlements({ ...d, endpoint: ok.url });
    assert.equal(r.source, "cache");
    assert.equal(r.plan, "team");
    assert.equal(r.notice, "network_error");
    const r2 = await resolveEntitlements({ ...d, endpoint: down.url });
    assert.equal(r2.source, "fallback", "endpoint が違えばキャッシュを使わない");
    assert.equal(down.seen.length, 1);
  } finally {
    await down.close();
  }
});

test("5xx では、同じ endpoint のキャッシュを使い、1 回しか呼ばない", async () => {
  const srv = await startServer((_r, n, res) => (n === 1 ? reply(res, 200, TEAM) : reply(res, 500, {})));
  try {
    const d = deps(srv.url);
    await resolveEntitlements(d);
    const r = await resolveEntitlements(d);
    assert.deepEqual([r.source, r.plan, r.notice], ["cache", "team", "http_error"]);
    assert.equal(srv.seen.length, 2);
  } finally {
    await srv.close();
  }
});

test("キャッシュが期限切れなら oss。別の鍵のキャッシュも使わない", async () => {
  const srv = await startServer((_r, n, res) => (n === 1 ? reply(res, 200, TEAM) : reply(res, 500, {})));
  try {
    const d = deps(srv.url);
    await resolveEntitlements(d);
    const later = await resolveEntitlements({ ...d, now: () => new Date("2027-01-02T00:00:00Z") });
    assert.deepEqual([later.plan, later.source, later.notice], ["oss", "fallback", "http_error"]);
    const other = await resolveEntitlements({ ...d, env: { TORUS_API_KEY: OTHER_KEY } });
    assert.deepEqual([other.plan, other.source], ["oss", "fallback"]);
  } finally {
    await srv.close();
  }
});

test("鍵が拒否されたら oss にして、キャッシュも消す（キャッシュに頼らない）", async () => {
  const srv = await startServer((_r, n, res) => (n === 1 ? reply(res, 200, TEAM) : reply(res, 401, {})));
  try {
    const d = deps(srv.url);
    await resolveEntitlements(d);
    assert.ok(fs.existsSync(d.cacheFile));
    const r = await resolveEntitlements(d);
    assert.deepEqual(r, { plan: "oss", features: [], source: "remote", notice: "key_rejected" });
    assert.ok(!fs.existsSync(d.cacheFile));
  } finally {
    await srv.close();
  }
});

test("不正な応答（形の違い・期限切れ・壊れた JSON）は信用せず、キャッシュも書かない", async () => {
  const bodies: unknown[] = [
    { plan: "enterprise", features: [], expires_at: TEAM.expires_at },
    { plan: "team", features: "all", expires_at: TEAM.expires_at },
    { plan: "team", features: ["Bad Feature!"], expires_at: TEAM.expires_at },
    { plan: "team", features: [], expires_at: "2020-01-01T00:00:00Z" },
    { plan: "team", features: [] },
  ];
  for (const body of bodies) {
    const srv = await startServer((_r, _n, res) => reply(res, 200, body));
    try {
      const d = deps(srv.url);
      const r = await resolveEntitlements(d);
      assert.deepEqual([r.plan, r.source, r.notice], ["oss", "fallback", "invalid_response"], JSON.stringify(body));
      assert.ok(!fs.existsSync(d.cacheFile));
    } finally {
      await srv.close();
    }
  }
  const srv = await startServer((_r, _n, res) => {
    res.writeHead(200);
    res.end("<html>");
  });
  try {
    assert.equal((await resolveEntitlements(deps(srv.url))).notice, "invalid_response");
  } finally {
    await srv.close();
  }
});

test("3 秒のタイムアウト（ここでは短くして）で打ち切り、例外にしない", async () => {
  const srv = await startServer(() => undefined);
  try {
    const started = Date.now();
    const r = await resolveEntitlements(deps(srv.url, { timeoutMs: 80 }));
    assert.deepEqual([r.plan, r.source, r.notice], ["oss", "fallback", "timeout"]);
    assert.ok(Date.now() - started < 2000);
    assert.equal(srv.seen.length, 1, "再試行しない");
  } finally {
    await srv.close();
  }
});

test("TORUS_ENDPOINT が決まりに合わなければ、鍵を送らない（クエリ・フラグメント・認証情報・http）", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, TEAM));
  try {
    for (const endpoint of [`${srv.url}?x=1`, `${srv.url}#f`, `${srv.url}/#`, srv.url.replace("http://", "http://u:p@"), "http://example.com", "ftp://example.com"]) {
      const r = await resolveEntitlements(deps(endpoint, { fetch: () => assert.fail(`通信してはいけない：${endpoint}`) }));
      assert.deepEqual(r, { plan: "oss", features: [], source: "none", notice: "invalid_endpoint" }, endpoint);
    }
    assert.equal(srv.seen.length, 0);
  } finally {
    await srv.close();
  }
});

test("接続できない・リダイレクトでも例外にしない", async () => {
  const closed = await startServer(() => undefined);
  const url = closed.url;
  await closed.close();
  assert.equal((await resolveEntitlements(deps(url))).notice, "network_error");
  const redirect = await startServer((_r, _n, res) => {
    res.writeHead(302, { Location: "http://127.0.0.1:1/steal" });
    res.end();
  });
  try {
    const r = await resolveEntitlements(deps(redirect.url));
    assert.deepEqual([r.plan, r.source], ["oss", "fallback"]);
    assert.equal(redirect.seen.length, 1);
  } finally {
    await redirect.close();
  }
});

test("キャッシュの置き場所に書けなくても例外にしない", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, TEAM));
  try {
    const blocker = path.join(tmpDir(), "file");
    fs.writeFileSync(blocker, "x");
    const r = await resolveEntitlements(deps(srv.url, { cacheFile: path.join(blocker, "sub", "license.json") }));
    assert.deepEqual([r.plan, r.source], ["team", "remote"]);
  } finally {
    await srv.close();
  }
});
