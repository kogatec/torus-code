import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { generateApiKey } from "../lib/api-key.ts";
import { BodyTooLargeError, contentLengthOf, readLimitedText } from "../lib/body.ts";
import { checkStripeEnv, checkSupabaseEnv } from "../lib/config.ts";
import type { LogEntry } from "../lib/log.ts";
import type { TorusEvent } from "../lib/event.ts";
import type { AllowRow, EventRow, RepositoryRow } from "../lib/event-row.ts";
import { handleIngest, handleLicenseVerify, handleStripeWebhook, MAX_BODY_BYTES, type IngestRequest } from "../lib/handlers.ts";
import { handleAllows, handleTrend, parseUserJwt } from "../lib/repo-api.ts";
import type { SubscriptionChange } from "../lib/stripe-plan.ts";
import { StoreError, type BillingStore, type IngestStore, type OrgRecord } from "../lib/store.ts";
import { REQUEST_TIMEOUT_MS, SupabaseStore } from "../lib/supabase.ts";

function req(authorization: string | null, body: string, contentLength: number | null = null): IngestRequest {
  return { authorization, contentLength, readBody: async () => body };
}
const quiet = (logs: LogEntry[] = []) => ({ requestId: "req-1", log: (e: LogEntry) => void logs.push(e) });

const key = generateApiKey();
const AUTH = `Bearer ${key.token}`;

function event(): TorusEvent {
  return {
    schema: "torus.event.v1",
    event_id: "123e4567-e89b-42d3-a456-426614174000",
    type: "audit.completed",
    occurred_at: "2026-12-01T10:00:00Z",
    project: { id: "a".repeat(64), name: "demo", repo: null, branch: null, commit: null },
    tool: { name: "torus-code", version: "0.6.0" },
    summary: { total: 0, blocking: 0, by_principle: {}, waived: 0, invalid_allows: 0, delta_total: null },
    allows: [],
  };
}

class FakeStore implements IngestStore {
  seen = new Set<string>();
  ingested: { repo: RepositoryRow; event: EventRow; allows: AllowRow[] }[] = [];
  revoked: string | null = null;
  org: OrgRecord | null = { id: "org1", plan: "team" };
  down = false;

  async findKeyByPrefix(prefix: string) {
    if (this.down) throw new StoreError("down");
    return prefix === key.prefix ? { keyHash: key.hash, orgId: "org1", revokedAt: this.revoked } : null;
  }
  async getOrg() {
    return this.org;
  }
  async ingest(repo: RepositoryRow, e: EventRow, allows: AllowRow[]) {
    const id = `${e.org_id}/${e.event_id}`; // 一意性は組織ごと
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.ingested.push({ repo, event: e, allows });
    return true;
  }
}

test("ingest: 202 のあと同じ event_id は 200", async () => {
  const store = new FakeStore();
  const body = JSON.stringify(event());
  assert.equal((await handleIngest(store, req(AUTH, body), quiet())).status, 202);
  assert.equal((await handleIngest(store, req(AUTH, body), quiet())).status, 200);
  assert.equal(store.ingested.length, 1);
  assert.equal(store.ingested[0].event.org_id, "org1");
});

test("ingest: 401（鍵なし・形が違う・知らない・失効）", async () => {
  const store = new FakeStore();
  const body = JSON.stringify(event());
  assert.equal((await handleIngest(store, req(null, body), quiet())).status, 401);
  assert.equal((await handleIngest(store, req("Bearer nope", body), quiet())).status, 401);
  const other = generateApiKey();
  assert.equal((await handleIngest(store, req(`Bearer ${other.token}`, body), quiet())).status, 401);
  // prefix は同じで秘密だけ違う
  const forged = `Bearer torus_${key.prefix}_${"0".repeat(48)}`;
  assert.equal((await handleIngest(store, req(forged, body), quiet())).status, 401);
  store.revoked = "2026-12-02T00:00:00Z";
  assert.equal((await handleIngest(store, req(AUTH, body), quiet())).status, 401);
});

test("ingest: 402（team でない）・400（JSON・スキーマ・大きすぎる本文）", async () => {
  const store = new FakeStore();
  store.org = { id: "org1", plan: "oss" };
  assert.equal((await handleIngest(store, req(AUTH, JSON.stringify(event())), quiet())).status, 402);
  store.org = { id: "org1", plan: "team" };
  assert.equal((await handleIngest(store, req(AUTH, "{"), quiet())).status, 400);
  const bad = { ...event(), type: "x" };
  const r = await handleIngest(store, req(AUTH, JSON.stringify(bad)), quiet());
  assert.equal(r.status, 400);
  assert.equal(store.ingested.length, 0);
  assert.equal(r.body.request_id, "req-1");
});

test("ingest: 認証より先に本文を読まない（401 が先）", async () => {
  assert.equal((await handleIngest(new FakeStore(), req(null, "{"))).status, 401);
});

test("ingest: 認証してから本文を読む。宣言が大きければ 413、読み取りが上限を超えても 413", async () => {
  const store = new FakeStore();
  let reads = 0;
  const counting = (authorization: string | null, contentLength: number | null, fail = false): IngestRequest => ({
    authorization,
    contentLength,
    readBody: async () => {
      reads++;
      if (fail) throw new BodyTooLargeError("big");
      return JSON.stringify(event());
    },
  });
  assert.equal((await handleIngest(store, counting(null, 10), quiet())).status, 401);
  assert.equal((await handleIngest(store, counting("Bearer nope", 10), quiet())).status, 401);
  assert.equal(reads, 0); // 認証前には本文を読まない
  assert.equal((await handleIngest(store, counting(AUTH, MAX_BODY_BYTES + 1), quiet())).status, 413);
  assert.equal(reads, 0); // 宣言が大きければ読まない
  assert.equal((await handleIngest(store, counting(AUTH, null, true), quiet())).status, 413);
  assert.equal((await handleIngest(store, counting(AUTH, 100), quiet())).status, 202);
});

test("ingest: 他の組織が同じ event_id を送っても重複にならない（一意性は組織ごと）", async () => {
  const store = new FakeStore();
  const body = JSON.stringify(event());
  assert.equal((await handleIngest(store, req(AUTH, body), quiet())).status, 202);
  store.org = { id: "org1", plan: "team" };
  const other = new FakeStore();
  other.seen.add("org2/" + event().event_id);
  assert.equal((await handleIngest(other, req(AUTH, body), quiet())).status, 202);
});

test("readLimitedText: 上限内は読め、超えたら BodyTooLargeError。Content-Length の解析", async () => {
  const ok = new Request("http://x/", { method: "POST", body: "hello" });
  assert.equal(await readLimitedText(ok, 10), "hello");
  const big = new Request("http://x/", { method: "POST", body: "x".repeat(50) });
  await assert.rejects(readLimitedText(big, 10), BodyTooLargeError);
  assert.equal(await readLimitedText(new Request("http://x/"), 10), "");
  const withLength = new Request("http://x/", { method: "POST", body: "abc", headers: { "content-length": "3" } });
  assert.equal(contentLengthOf(withLength), 3);
  assert.equal(contentLengthOf(new Request("http://x/", { headers: { "content-length": "abc" } })), null);
  assert.equal(contentLengthOf(new Request("http://x/")), null);
});

test("config: Stripe の設定は欠け・プレースホルダを検出し、値は problems に出さない", () => {
  const good = { STRIPE_SECRET_KEY: "k", STRIPE_WEBHOOK_SECRET: "w", STRIPE_TEAM_PRICE_IDS: "price_1Abc23Def, price_9Zyx87Wvu" };
  const okResult = checkStripeEnv(good);
  assert.deepEqual(okResult.problems, []);
  assert.deepEqual([...(okResult.config?.teamPriceIds ?? [])], ["price_1Abc23Def", "price_9Zyx87Wvu"]);
  assert.ok(checkStripeEnv({}).problems.length >= 3);
  assert.equal(checkStripeEnv({ ...good, STRIPE_TEAM_PRICE_IDS: "" }).config, null);
  assert.equal(checkStripeEnv({ ...good, STRIPE_TEAM_PRICE_IDS: "price_xxx" }).config, null);
  assert.equal(checkStripeEnv({ ...good, STRIPE_TEAM_PRICE_IDS: "price_1Abc23Def,oops" }).config, null);
  const leaked = checkStripeEnv({ ...good, STRIPE_SECRET_KEY: "", STRIPE_TEAM_PRICE_IDS: "price_xxx" });
  assert.ok(!JSON.stringify(leaked.problems).includes("price_xxx"));
  assert.equal(checkSupabaseEnv({ SUPABASE_URL: "u", SUPABASE_ANON_KEY: "a", SUPABASE_SERVICE_ROLE_KEY: "s" }).problems.length, 0);
  assert.deepEqual(checkSupabaseEnv({ SUPABASE_URL: "u" }).problems, ["SUPABASE_SERVICE_ROLE_KEY is not set", "SUPABASE_ANON_KEY is not set"]);
});

test("ingest: 保存先が落ちていれば 503（内部の詳細は返さない）", async () => {
  const store = new FakeStore();
  store.down = true;
  const logs: LogEntry[] = [];
  const r = await handleIngest(store, req(AUTH, JSON.stringify(event())), quiet(logs));
  assert.equal(r.status, 503);
  assert.deepEqual(r.body, { error: "service_unavailable", request_id: "req-1" });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].request_id, "req-1");
  assert.ok(!JSON.stringify(logs).includes(key.token)); // 秘密はログに出ない
});

test("license/verify: team は features つき、oss は空、鍵が違えば 401", async () => {
  const store = new FakeStore();
  const now = new Date("2026-12-01T00:00:00Z");
  const team = await handleLicenseVerify(store, AUTH, now);
  assert.equal(team.status, 200);
  assert.equal(team.body.plan, "team");
  assert.deepEqual(team.body.features, ["pack:pro-fintech-web3", "cloud:dashboard"]);
  assert.equal(team.body.expires_at, "2026-12-02T00:00:00.000Z");
  store.org = { id: "org1", plan: "oss" };
  const oss = await handleLicenseVerify(store, AUTH, now);
  assert.deepEqual([oss.body.plan, oss.body.features], ["oss", []]);
  assert.equal((await handleLicenseVerify(store, "Bearer x", now)).status, 401);
});

// --- Stripe webhook（署名は HMAC で組み立てた最小の偽物。本物の Stripe SDK は使っていない） ---
const SECRET = randomBytes(16).toString("hex"); // テストごとに作る使い捨て
function sign(body: string): string {
  return createHmac("sha256", SECRET).update(body).digest("hex");
}
function verify(body: string, signature: string): unknown {
  if (sign(body) !== signature) throw new Error("bad signature");
  return JSON.parse(body);
}
class FakeBilling implements BillingStore {
  seen = new Set<string>();
  applied: (SubscriptionChange | null)[] = [];
  fail = false;
  created: number[] = [];
  async applyStripeEvent(id: string, _type: string, created: number, change: SubscriptionChange | null) {
    this.created.push(created);
    if (this.fail) throw new StoreError("down");
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.applied.push(change);
    return true;
  }
}
const stripeBody = JSON.stringify({
  id: "evt_1",
  created: 1790000000,
  type: "customer.subscription.created",
  data: { object: { id: "sub_1", customer: "cus_1", status: "active", items: { data: [{ price: { id: "price_team" } }] } } },
});

test("stripe webhook: 署名が合えば反映、同じ ID は重複", async () => {
  const store = new FakeBilling();
  const deps = { store, teamPriceIds: new Set(["price_team"]), verify };
  assert.deepEqual(await handleStripeWebhook(deps, stripeBody, sign(stripeBody)), { status: 200, body: { status: "processed" } });
  assert.equal((store.applied[0] as SubscriptionChange).plan, "team");
  assert.deepEqual(store.created, [1790000000]); // event.created を渡す
  assert.deepEqual((await handleStripeWebhook(deps, stripeBody, sign(stripeBody))).body, { status: "duplicate" });
});

test("stripe webhook: 署名なし・不一致・本文の改ざんは 400 で何も反映しない", async () => {
  const store = new FakeBilling();
  const deps = { store, teamPriceIds: new Set(["price_team"]), verify };
  assert.equal((await handleStripeWebhook(deps, stripeBody, null)).status, 400);
  assert.equal((await handleStripeWebhook(deps, stripeBody, "deadbeef")).status, 400);
  assert.equal((await handleStripeWebhook(deps, stripeBody + " ", sign(stripeBody))).status, 400);
  assert.equal(store.applied.length, 0);
});

test("stripe webhook: 反映に失敗したら 500（Stripe に再送させる）。関係ないイベントは記録だけ", async () => {
  const store = new FakeBilling();
  const deps = { store, teamPriceIds: new Set(["price_team"]), verify };
  store.fail = true;
  assert.equal((await handleStripeWebhook(deps, stripeBody, sign(stripeBody), quiet())).status, 500);
  store.fail = false;
  const other = JSON.stringify({ id: "evt_2", created: 1790000001, type: "invoice.paid", data: {} });
  assert.equal((await handleStripeWebhook(deps, other, sign(other))).status, 200);
  assert.deepEqual(store.applied, [null]);
});

// --- ダッシュボードの読み取り ---
const REPO = "123e4567-e89b-42d3-a456-426614174001";

test("trend/allows: 不正な ID は 400、問い合わせは固定の形", async () => {
  const paths: string[] = [];
  const query = async (p: string) => {
    paths.push(p);
    return [];
  };
  assert.equal((await handleTrend(query, "x' or 1=1")).status, 400);
  assert.equal((await handleAllows(query, "../x")).status, 400);
  assert.equal(paths.length, 0);
  const t = await handleTrend(query, REPO);
  assert.equal(t.status, 200);
  assert.ok(paths[0].includes(`repository_id=eq.${REPO}`));
});

test("allows: 最新のイベントの allows を返す", async () => {
  const eid = "123e4567-e89b-42d3-a456-426614174002";
  const query = async (p: string) =>
    p.startsWith("events?") ? [{ event_id: eid, occurred_at: "2026-12-01T00:00:00Z" }] : [{ principle: "SEC-IV-001", rule_id: "r", file: "a.ts", line: 1, reason: null }];
  const r = await handleAllows(query, REPO);
  assert.equal(r.body.event_id, eid);
  assert.equal((r.body.allows as unknown[]).length, 1);
  const none = await handleAllows(async () => [], REPO);
  assert.deepEqual(none.body, { event_id: null, allows: [] });
});

test("trend/allows: audit.completed だけで絞る。check.completed が混ざっても値は跳ねない", async () => {
  type Row = Record<string, unknown>;
  const events: Row[] = [
    { event_id: "123e4567-e89b-42d3-a456-426614174010", type: "audit.completed", occurred_at: "2026-12-01T10:00:00Z", total: 50, blocking: 0, invalid_allows: 0, by_principle: {} },
    { event_id: "123e4567-e89b-42d3-a456-426614174011", type: "check.completed", occurred_at: "2026-12-01T12:00:00Z", total: 1, blocking: 0, invalid_allows: 0, by_principle: {} },
  ];
  // 偽の PostgREST: type=eq.X の絞り込みだけを解釈する
  const query = async (p: string): Promise<Row[]> => {
    const m = /type=eq\.([a-z.]+)/.exec(p);
    const rows = m ? events.filter((e) => e.type === m[1]) : events;
    if (p.startsWith("allows?")) return [{ principle: "SEC-IV-001", rule_id: "r", file: "a.ts", line: 1, reason: "x" }];
    return p.includes("select=event_id,occurred_at") ? rows.slice(-1) : rows;
  };
  const trend = await handleTrend(query, REPO);
  assert.deepEqual((trend.body.points as { total: number }[]).map((p) => p.total), [50]);
  const allows = await handleAllows(query, REPO);
  assert.equal(allows.body.event_id, "123e4567-e89b-42d3-a456-426614174010");
});

test("trend: 保存先が落ちていれば 503", async () => {
  const r = await handleTrend(async () => {
    throw new StoreError("down");
  }, REPO, quiet());
  assert.equal(r.status, 503);
  assert.equal(r.body.request_id, "req-1");
});

test("parseUserJwt: JWT の形だけ通す", () => {
  assert.equal(parseUserJwt("Bearer aaa.bbb.ccc"), "aaa.bbb.ccc");
  assert.equal(parseUserJwt("Bearer not-a-jwt"), null);
  assert.equal(parseUserJwt(null), null);
});

// --- Supabase 実装（fetch は偽物） ---
test("SupabaseStore: タイムアウトを付け、失敗は StoreError にする", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify([{ key_hash: "h", org_id: "o", revoked_at: null }]), { status: 200 });
  }) as unknown as typeof fetch;
  const config = { url: "http://localhost:54321", serviceRoleKey: "svc", anonKey: "anon" };
  const found = await new SupabaseStore(config, doFetch).findKeyByPrefix("abcd1234");
  assert.deepEqual(found, { keyHash: "h", orgId: "o", revokedAt: null });
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(REQUEST_TIMEOUT_MS, 5000);

  const failing = (async () => new Response("x", { status: 500 })) as unknown as typeof fetch;
  await assert.rejects(new SupabaseStore(config, failing).getOrg("o"), (err: unknown) => err instanceof StoreError && err.cause instanceof Error);
  const badJson = (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(new SupabaseStore(config, badJson).getOrg("o"), (err: unknown) => err instanceof StoreError && err.cause instanceof SyntaxError);
  const unreachable = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  await assert.rejects(new SupabaseStore(config, unreachable).getOrg("o"), StoreError);
});
