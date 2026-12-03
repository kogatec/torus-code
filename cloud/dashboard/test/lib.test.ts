import assert from "node:assert/strict";
import { test } from "node:test";
import { generateApiKey, hashKey, keyMatches, parseBearer, prefixOf } from "../lib/api-key.ts";
import { validateEvent, type TorusEvent } from "../lib/event.ts";
import { toAllowRows, toEventRow, toRepositoryRow } from "../lib/event-row.ts";
import { parseTeamPriceIds, planChangeFromEvent, planFor } from "../lib/stripe-plan.ts";
import { buildTrend } from "../lib/trend.ts";

function validEvent(): TorusEvent {
  return {
    schema: "torus.event.v1",
    event_id: "123e4567-e89b-42d3-a456-426614174000",
    type: "check.completed",
    occurred_at: "2026-12-01T10:00:00Z",
    project: { id: "a".repeat(64), name: "demo", repo: "o/r", branch: "main", commit: "b".repeat(40) },
    tool: { name: "torus-code", version: "0.6.0" },
    summary: { total: 2, blocking: 1, by_principle: { "SEC-IV-001": 1, "SIM-FN-001": 1 }, waived: 1, invalid_allows: 0, delta_total: null },
    allows: [{ principle: "SEC-IV-001", rule_id: "r", file: "src/a.ts", line: 4, reason: "仕様" }],
  };
}

test("validateEvent: 正しいイベントは通る", () => {
  assert.equal(validateEvent(validEvent()).ok, true);
});

test("validateEvent: null 可の欄と delta_total の負数", () => {
  const e = validEvent();
  e.project.repo = null;
  e.project.branch = null;
  e.project.commit = null;
  e.summary.delta_total = -3;
  assert.equal(validateEvent(e).ok, true);
});

/** "a.b.0.c" のパスで値を置く（undefined なら消す）。any を使わずに、壊した入力を作るための道具 */
function setPath(root: unknown, dotted: string, value: unknown): void {
  const keys = dotted.split(".");
  let node = root as Record<string, unknown>;
  for (const k of keys.slice(0, -1)) node = node[k] as Record<string, unknown>;
  const last = keys[keys.length - 1];
  if (value === undefined) delete node[last];
  else node[last] = value;
}

test("validateEvent: 約束違反はすべて弾く", () => {
  const INT_OVER = 2147483648;
  const cases: [string, string, unknown][] = [
    ["schema", "schema", "x"],
    ["uuid v4 でない", "event_id", "123e4567-e89b-12d3-a456-426614174000"],
    ["type", "type", "other"],
    ["日時", "occurred_at", "yesterday"],
    ["未知のプロパティ", "extra", 1],
    ["project.id", "project.id", "abc"],
    ["project.repo", "project.repo", "no-slash"],
    ["commit", "project.commit", "zz"],
    ["tool.name", "tool.name", "other"],
    ["total が負", "summary.total", -1],
    ["total が小数", "summary.total", 1.5],
    ["total が int 上限超え", "summary.total", INT_OVER],
    ["delta_total が int 下限割れ", "summary.delta_total", -INT_OVER - 1],
    ["waived が int 上限超え", "summary.waived", INT_OVER],
    ["by_principle のキー", "summary.by_principle", { bad: 1 }],
    ["by_principle の値", "summary.by_principle", { "SEC-IV-001": -1 }],
    ["by_principle の値が int 上限超え", "summary.by_principle", { "SEC-IV-001": INT_OVER }],
    ["allows が配列でない", "allows", {}],
    ["allow の line が 0", "allows.0.line", 0],
    ["allow の line が int 上限超え", "allows.0.line", INT_OVER],
    ["allow の reason が数値", "allows.0.reason", 5],
    ["allows が 1001 件", "allows", Array.from({ length: 1001 }, () => validEvent().allows[0])],
    ["必須欠落", "summary", undefined],
  ];
  for (const [name, path, value] of cases) {
    const e = validEvent();
    setPath(e, path, value);
    assert.equal(validateEvent(e).ok, false, name);
  }
  assert.equal(validateEvent(null).ok, false);
  assert.equal(validateEvent([]).ok, false);
});

test("validateEvent: int の上限ちょうどは通る", () => {
  const e = validEvent();
  e.summary.total = 2147483647;
  e.summary.delta_total = -2147483648;
  e.allows[0].line = 2147483647;
  assert.equal(validateEvent(e).ok, true);
});

test("validateEvent: reason が null（理由のない allow）は通る", () => {
  const e = validEvent();
  e.allows[0].reason = null;
  assert.equal(validateEvent(e).ok, true);
});

test("api-key: 生成・解析・照合", () => {
  const k = generateApiKey();
  assert.match(k.token, /^torus_[0-9a-f]{8}_[0-9a-f]{48}$/);
  assert.equal(prefixOf(k.token), k.prefix);
  assert.equal(parseBearer(`Bearer ${k.token}`), k.token);
  assert.equal(keyMatches(k.token, k.hash), true);
  assert.equal(keyMatches(k.token, hashKey("torus_00000000_" + "0".repeat(48))), false);
  assert.equal(keyMatches(k.token, "abcd"), false);
});

test("api-key: 形の違うヘッダーは null", () => {
  for (const h of [null, undefined, "", "Basic abc", "Bearer", "Bearer x", "bearer torus_00000000_" + "0".repeat(48)]) {
    assert.equal(parseBearer(h), null);
  }
});

test("event-row: 行への変換", () => {
  const e = validEvent();
  const row = toEventRow(e, "org1");
  assert.equal(row.event_id, e.event_id);
  assert.equal(row.org_id, "org1");
  assert.equal(row.tool_version, "0.6.0");
  assert.equal(row.total, 2);
  assert.deepEqual(row.by_principle, e.summary.by_principle);
  const allows = toAllowRows(e);
  assert.equal(allows.length, 1);
  assert.deepEqual([allows[0].file, allows[0].line, allows[0].reason], ["src/a.ts", 4, "仕様"]);
  assert.deepEqual(toRepositoryRow(e, "org1"), { org_id: "org1", project_id: "a".repeat(64), name: "demo", github_repo: "o/r" });
});

test("trend: 1日の最後のイベントを採り、前日比を出す", () => {
  const ev = (at: string, total: number, p: Record<string, number> = {}) => ({ occurred_at: at, total, blocking: 0, invalid_allows: 0, by_principle: p });
  const t = buildTrend([
    ev("2026-12-02T12:00:00Z", 8, { B: 1, A: 7 }),
    ev("2026-12-01T09:00:00Z", 10),
    ev("2026-12-01T18:00:00Z", 9),
  ]);
  assert.deepEqual(t.points.map((p) => [p.day, p.total, p.delta_total]), [["2026-12-01", 9, null], ["2026-12-02", 8, -1]]);
  assert.deepEqual(t.latest_by_principle, [{ principle: "A", count: 7 }, { principle: "B", count: 1 }]);
  assert.deepEqual(buildTrend([]), { points: [], latest_by_principle: [] });
});

function subEvent(type: string, status: string, price = "price_team"): unknown {
  return {
    id: "evt_1",
    type,
    data: { object: { id: "sub_1", customer: "cus_1", status, items: { data: [{ price: { id: "price_other" }, current_period_end: 1790000000 }, { price: { id: price }, current_period_end: 1796000000 }] } } },
  };
}

test("stripe-plan: 有料の状態と team の価格だけが team", () => {
  const team = parseTeamPriceIds("price_team, price_b");
  assert.equal(planFor("active", ["price_b"], team), "team");
  assert.equal(planFor("trialing", ["price_team"], team), "team");
  assert.equal(planFor("past_due", ["price_team"], team), "oss");
  assert.equal(planFor("canceled", ["price_team"], team), "oss");
  assert.equal(planFor("active", ["price_other"], team), "oss");
  assert.equal(planFor("active", [], team), "oss");
  assert.equal(planFor("active", ["price_other", "price_b"], team), "team");
});

test("stripe-plan: イベントの変換", () => {
  const team = parseTeamPriceIds("price_team");
  const c = planChangeFromEvent(subEvent("customer.subscription.updated", "active"), team);
  assert.deepEqual(c, {
    kind: "subscription",
    subscriptionId: "sub_1",
    customerId: "cus_1",
    status: "active",
    priceId: "price_team",
    plan: "team",
    currentPeriodEnd: new Date(1796000000 * 1000).toISOString(),
  });
  const deleted = planChangeFromEvent(subEvent("customer.subscription.deleted", "active"), team);
  assert.equal(deleted.kind === "subscription" && deleted.plan, "oss");
  assert.deepEqual(planChangeFromEvent({ type: "invoice.paid", data: {} }, team), { kind: "ignore" });
  assert.deepEqual(planChangeFromEvent({ type: "customer.subscription.created", data: { object: {} } }, team), { kind: "ignore" });
  assert.deepEqual(planChangeFromEvent(null, team), { kind: "ignore" });
});

test("stripe-plan: 古い形（購読本体の current_period_end）も読める。period end は items の最大", () => {
  const team = parseTeamPriceIds("price_team");
  const legacy = {
    id: "evt_2",
    type: "customer.subscription.updated",
    data: { object: { id: "sub_1", customer: "cus_1", status: "active", current_period_end: 1700000000, items: { data: [{ price: { id: "price_team" } }] } } },
  };
  const c = planChangeFromEvent(legacy, team);
  assert.equal(c.kind === "subscription" && c.currentPeriodEnd, new Date(1700000000 * 1000).toISOString());
});
