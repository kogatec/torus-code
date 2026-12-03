import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { Finding } from "../src/core/checker.ts";
import type { CloudConfig } from "../src/core/cloud-config.ts";
import {
  buildEvent,
  buildSlackBody,
  githubRepo,
  isCompleteRun,
  normalizeOrigin,
  projectId,
  readGitInfo,
  sendEvent,
  type SendDeps,
  type TorusEvent,
} from "../src/core/events.ts";
import { git } from "../src/core/git.ts";
import { reply, startServer } from "./cloud-helpers.ts";
import { tmpDir } from "./helpers.ts";

const SCHEMA = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "cloud", "contracts", "torus-event.v1.schema.json"), "utf8"));

/** 約束の JSON Schema で使っている範囲だけを検証する小さな検証器（依存を足さないため） */
function validate(value: unknown, schema: any, at = "$"): string[] {
  const errs: string[] = [];
  if (schema.const !== undefined && value !== schema.const) errs.push(`${at}: const`);
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${at}: enum`);
  if (schema.type) {
    const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
    const ok = types.some((t) => t === actual || (t === "number" && typeof value === "number") || (t === "object" && actual === "object"));
    if (!ok) return [...errs, `${at}: type ${actual}`];
  }
  if (typeof value === "string") {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(`${at}: pattern`);
    if (schema.minLength !== undefined && value.length < schema.minLength) errs.push(`${at}: minLength`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errs.push(`${at}: maxLength`);
    if (schema.format === "date-time" && (Number.isNaN(Date.parse(value)) || !value.endsWith("Z"))) errs.push(`${at}: date-time`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${at}: minimum`);
  }
  if (Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errs.push(`${at}: maxItems`);
    if (schema.items) value.forEach((v, i) => errs.push(...validate(v, schema.items, `${at}[${i}]`)));
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const r of schema.required ?? []) if (!(r in obj)) errs.push(`${at}.${r}: required`);
    for (const [k, v] of Object.entries(obj)) {
      if (schema.propertyNames?.pattern && !new RegExp(schema.propertyNames.pattern).test(k)) errs.push(`${at}.${k}: propertyNames`);
      if (schema.properties?.[k]) errs.push(...validate(v, schema.properties[k], `${at}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${at}.${k}: additional property`);
      else if (typeof schema.additionalProperties === "object") errs.push(...validate(v, schema.additionalProperties, `${at}.${k}`));
    }
  }
  return errs;
}

function finding(over: Partial<Finding> = {}): Finding {
  return {
    ruleId: "sec-secret-005-ts-named-literal",
    principle: "SEC-SECRET-005",
    severity: "error",
    blocking: true,
    file: "src/a.ts",
    line: 3,
    endLine: 3,
    column: 1,
    message: "秘密情報をコードに書いています",
    snippet: "const apiKey = 'SECRET-SOURCE-CODE'",
    fingerprint: "f",
    ...over,
  };
}
const RESULT = {
  findings: [finding(), finding({ line: 9 }), finding({ ruleId: "res-retry-012-ts-unbounded-retry", principle: "RES-RETRY-012", severity: "warning", blocking: false })],
  waived: [{ finding: finding({ file: "src/b.ts", line: 7 }), reason: "テスト用の固定値" }],
  invalidAllows: [finding({ file: "src/c.ts", line: 2 })],
};
const GIT = { originUrl: "https://ghp_TOKEN123@github.com/Kogatec/Torus-Code.git", branch: "main", commit: "a".repeat(40) };

function event(over: Partial<Parameters<typeof buildEvent>[0]> = {}): TorusEvent {
  return buildEvent({ type: "audit.completed", root: "/work/app", result: RESULT, deltaTotal: -2, toolVersion: "0.6.0", git: GIT, now: new Date("2026-12-03T01:02:03Z"), ...over });
}

test("組み立てたイベントは約束の JSON Schema に合う（必須項目あり・余計な項目なし）", () => {
  for (const e of [event(), event({ type: "check.completed", deltaTotal: null }), event({ git: { originUrl: null, branch: null, commit: null } })]) {
    assert.deepEqual(validate(e, SCHEMA), []);
  }
  const e = event();
  assert.deepEqual(Object.keys(e).sort(), [...SCHEMA.required].sort());
  assert.deepEqual(validate({ ...e, extra: 1 }, SCHEMA), ["$.extra: additional property"]);
  assert.ok(validate({ ...e, event_id: "nope" }, SCHEMA).length > 0, "検証器が違反を見つけられること");
});

test("集計・例外の一覧・delta が結果と合い、ソースコードは入らない", () => {
  const e = event();
  assert.deepEqual(e.summary, { total: 3, blocking: 2, by_principle: { "SEC-SECRET-005": 2, "RES-RETRY-012": 1 }, waived: 1, invalid_allows: 1, delta_total: -2 });
  assert.deepEqual(e.allows, [
    { principle: "SEC-SECRET-005", rule_id: "sec-secret-005-ts-named-literal", file: "src/b.ts", line: 7, reason: "テスト用の固定値" },
    { principle: "SEC-SECRET-005", rule_id: "sec-secret-005-ts-named-literal", file: "src/c.ts", line: 2, reason: null },
  ]);
  assert.ok(!JSON.stringify(e).includes("SECRET-SOURCE-CODE"));
  assert.equal(event({ type: "check.completed", deltaTotal: 5 }).summary.delta_total, null);
  assert.equal(event().occurred_at, "2026-12-03T01:02:03.000Z");
  assert.match(buildEvent({ type: "audit.completed", root: "/x", result: RESULT, deltaTotal: null, toolVersion: "1", git: GIT }).event_id, /^[0-9a-f-]{36}$/);
});

test("絶対パスは root からの相対・スラッシュ区切りにし、上限を守る", () => {
  const e = event({ result: { ...RESULT, waived: [{ finding: finding({ file: "/work/app/src/deep/x.ts" }), reason: "r".repeat(5000) }] } });
  assert.equal(e.allows[0].file, "src/deep/x.ts");
  assert.equal(e.allows[0].reason?.length, 2000);
  const many = Array.from({ length: 1500 }, (_, i) => finding({ line: i + 1 }));
  assert.equal(event({ result: { findings: [], waived: [], invalidAllows: many } }).allows.length, 1000);
  assert.deepEqual(validate(event({ result: { findings: [finding({ principle: "bad id" })], waived: [], invalidAllows: [] } }), SCHEMA), []);
});

test("project.id は origin の正規化の sha256（認証情報・scheme・.git・大文字小文字・ssh/https の違いに依らない）", () => {
  const expected = crypto.createHash("sha256").update("github.com/kogatec/torus-code").digest("hex");
  for (const url of [
    "https://github.com/kogatec/torus-code.git",
    "https://user:ghp_secret@GitHub.com/Kogatec/Torus-Code/",
    "git@github.com:Kogatec/Torus-Code.git",
    "ssh://git@github.com:22/Kogatec/Torus-Code.git",
  ]) {
    assert.equal(normalizeOrigin(url), "github.com/kogatec/torus-code", url);
    assert.equal(projectId("/anywhere", url), expected);
  }
  assert.equal(projectId("/work/app", null), crypto.createHash("sha256").update("/work/app").digest("hex"));
  assert.equal(projectId("/work/app", "/srv/local/repo.git"), projectId("/work/app", null), "URL でない origin はパスのハッシュ");
  assert.ok(!JSON.stringify(event()).includes("ghp_TOKEN123"));
});

test("repo は github.com のときだけ owner/name", () => {
  assert.equal(githubRepo("git@github.com:Kogatec/Torus-Code.git"), "Kogatec/Torus-Code");
  assert.equal(githubRepo("https://tok@github.com/o/n.git"), "o/n");
  assert.equal(githubRepo("https://gitlab.com/o/n.git"), null);
  assert.equal(githubRepo("https://github.com/o/n/extra"), null);
  assert.equal(githubRepo(null), null);
  assert.equal(event().project.repo, "Kogatec/Torus-Code");
  assert.equal(event().project.name, "Torus-Code");
  assert.equal(event({ git: { ...GIT, originUrl: "https://gitlab.com/o/n.git" } }).project.repo, null);
  assert.equal(event({ git: { ...GIT, originUrl: null } }).project.name, "app");
});

test("readGitInfo は実際の git から読み、git の外では null", () => {
  const dir = tmpDir();
  assert.deepEqual(readGitInfo(dir), { originUrl: null, branch: null, commit: null });
  const run = (...a: string[]) => assert.equal(git(dir, a).status, 0, a.join(" "));
  run("init", "-q", "-b", "trunk");
  run("config", "user.email", "t@example.com");
  run("config", "user.name", "t");
  run("config", "commit.gpgsign", "false");
  run("remote", "add", "origin", "https://u:p@github.com/o/n.git");
  fs.writeFileSync(path.join(dir, "f"), "x");
  run("add", "f");
  run("commit", "-q", "-m", "init");
  const info = readGitInfo(dir);
  assert.equal(info.branch, "trunk");
  assert.match(info.commit ?? "", /^[0-9a-f]{40,64}$/);
  assert.equal(githubRepo(info.originUrl), "o/n");
});

test("errors があるときは完全な実行ではない", () => {
  assert.equal(isCompleteRun({ errors: [] }), true);
  assert.equal(isCompleteRun({ errors: ["ast-grep が失敗"] }), false);
});

// 試験用の辞書。実際の文は段階2で locales/ja.json・en.json に入れる
const DICT: Record<string, string> = {
  "cloud.slack.title.audit": "Audit: {project}",
  "cloud.slack.title.check": "Check: {project}",
  "cloud.slack.counts": "{total} findings ({blocking} blocking) / {waived} waived / {invalid} no reason",
  "cloud.slack.delta": "{delta} since last",
  "cloud.slack.top": "Top: {list}",
};
const t = (key: string, vars: Record<string, string | number> = {}) =>
  (DICT[key] ?? key).replace(/\{(\w+)\}/g, (_m, k) => String(vars[k] ?? `{${k}}`));

test("Slack の本文は t() で組み立て、特別な文字を逃がす", () => {
  const body = buildSlackBody(event(), t);
  assert.deepEqual(Object.keys(body), ["text"]);
  assert.equal(
    body.text,
    ["*Audit: Kogatec/Torus-Code*", "3 findings (2 blocking) / 1 waived / 1 no reason", "-2 since last", "Top: SEC-SECRET-005 2, RES-RETRY-012 1", "main @ aaaaaaa"].join("\n"),
  );
  assert.ok(buildSlackBody(event({ type: "check.completed", deltaTotal: null }), t).text.startsWith("*Check:"));
  assert.ok(!buildSlackBody(event({ type: "check.completed", deltaTotal: null }), t).text.includes("since last"));
  assert.ok(buildSlackBody(event({ deltaTotal: 4 }), t).text.includes("+4 since last"));
  const nasty = buildSlackBody(event({ git: { ...GIT, originUrl: null, branch: "<!channel>&" } }), t).text;
  assert.ok(nasty.includes("&lt;!channel&gt;&amp;") && !nasty.includes("<!channel>"));
});

// --- 送信 ---

const noSleep = async () => undefined;
function sendDeps(env: Record<string, string>, over: Partial<SendDeps> = {}): SendDeps {
  return { env, fetch, toolVersion: "0.6.0", t, sleep: noSleep, random: () => 0.5, ...over };
}
const hookConfig = (...hooks: [string, "json" | "slack", ("audit.completed" | "check.completed")[]][]): CloudConfig => ({
  webhooks: hooks.map(([urlEnv, format, events]) => ({ urlEnv, format, events })),
});

test("webhook（json）：本文・Idempotency-Key・User-Agent・署名を付けて送る", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, {}));
  try {
    const e = event();
    const out = await sendEvent(e, hookConfig(["HOOK", "json", ["audit.completed"]]), sendDeps({ HOOK: srv.url + "/h", TORUS_WEBHOOK_SECRET: "s3cret" }));
    assert.deepEqual(out, [{ target: "HOOK", status: "sent", attempts: 1, httpStatus: 200 }]);
    const [seen] = srv.seen;
    assert.equal(seen.url, "/h");
    assert.deepEqual(JSON.parse(seen.body), e);
    assert.equal(seen.headers["idempotency-key"], e.event_id);
    assert.equal(seen.headers["user-agent"], "torus-code/0.6.0");
    assert.equal(seen.headers["content-type"], "application/json");
    const mac = crypto.createHmac("sha256", "s3cret").update(seen.body).digest("hex");
    assert.equal(seen.headers["x-torus-signature"], `sha256=${mac}`);
    assert.equal(seen.headers.authorization, undefined, "webhook に API キーを送らない");
  } finally {
    await srv.close();
  }
});

test("TORUS_WEBHOOK_SECRET がなければ署名ヘッダーを付けない。Slack は {text} を送る", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, {}));
  try {
    const e = event();
    const out = await sendEvent(e, hookConfig(["SLACK", "slack", ["audit.completed"]]), sendDeps({ SLACK: srv.url }));
    assert.equal(out[0].status, "sent");
    assert.equal(srv.seen[0].headers["x-torus-signature"], undefined);
    assert.deepEqual(JSON.parse(srv.seen[0].body), buildSlackBody(e, t));
  } finally {
    await srv.close();
  }
});

test("購読していないイベントは送らない。url_env が未設定・URL が不正なら skipped", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 200, {}));
  try {
    const cfg = hookConfig(["A", "json", ["check.completed"]], ["B", "json", ["audit.completed"]], ["C", "json", ["audit.completed"]], ["D", "json", ["audit.completed"]]);
    const out = await sendEvent(event(), cfg, sendDeps({ A: srv.url, C: "http://example.com/insecure", D: srv.url }));
    assert.deepEqual(out, [
      { target: "B", status: "skipped", attempts: 0, reason: "url_env_unset" },
      { target: "C", status: "skipped", attempts: 0, reason: "invalid_url" },
      { target: "D", status: "sent", attempts: 1, httpStatus: 200 },
    ]);
    assert.equal(srv.seen.length, 1);
  } finally {
    await srv.close();
  }
});

test("再試行：5xx・429・408 は最大 3 回まで、待ちは指数的に伸びてジッターが入る。同じ Idempotency-Key", async () => {
  for (const status of [500, 503, 429, 408]) {
    const srv = await startServer((_r, _n, res) => reply(res, status, {}));
    try {
      const waits: number[] = [];
      const out = await sendEvent(event(), hookConfig(["H", "json", ["audit.completed"]]), sendDeps({ H: srv.url }, { sleep: async (ms) => void waits.push(ms), random: () => 0, baseDelayMs: 400 }));
      assert.deepEqual(out, [{ target: "H", status: "failed", attempts: 3, httpStatus: status, reason: "http_error" }], String(status));
      assert.equal(srv.seen.length, 3);
      assert.equal(new Set(srv.seen.map((s) => s.headers["idempotency-key"])).size, 1);
      assert.deepEqual(waits, [200, 400], "random=0 で下限（上限の半分）、2 回目は 2 倍");
    } finally {
      await srv.close();
    }
  }
  const waits: number[] = [];
  const srv = await startServer((_r, _n, res) => reply(res, 500, {}));
  try {
    await sendEvent(event(), hookConfig(["H", "json", ["audit.completed"]]), sendDeps({ H: srv.url }, { sleep: async (ms) => void waits.push(ms), random: () => 0.999, baseDelayMs: 400 }));
    assert.deepEqual(waits, [399, 799]);
  } finally {
    await srv.close();
  }
});

test("途中で成功すればそこで止める。Retry-After があればそれに従う（上限あり）", async () => {
  const srv = await startServer((_r, n, res) => (n === 1 ? reply(res, 429, {}, { "Retry-After": "2" }) : n === 2 ? reply(res, 502, {}) : reply(res, 202, {})));
  try {
    const waits: number[] = [];
    const out = await sendEvent(event(), hookConfig(["H", "json", ["audit.completed"]]), sendDeps({ H: srv.url }, { sleep: async (ms) => void waits.push(ms), random: () => 0, baseDelayMs: 400 }));
    assert.deepEqual(out, [{ target: "H", status: "sent", attempts: 3, httpStatus: 202 }]);
    assert.deepEqual(waits, [2000, 400]);
  } finally {
    await srv.close();
  }
});

test("400・401・403・404 は再試行しない", async () => {
  for (const [status, reason] of [[400, "rejected"], [401, "key_rejected"], [403, "key_rejected"], [404, "http_error"]] as const) {
    const srv = await startServer((_r, _n, res) => reply(res, status, {}));
    try {
      const out = await sendEvent(event(), hookConfig(["H", "json", ["audit.completed"]]), sendDeps({ H: srv.url }));
      assert.deepEqual(out, [{ target: "H", status: "failed", attempts: 1, httpStatus: status, reason }]);
      assert.equal(srv.seen.length, 1);
    } finally {
      await srv.close();
    }
  }
});

test("タイムアウトとネットワークの失敗は再試行し、最後に failed を返す（例外にしない）", async () => {
  const slow = await startServer(() => undefined);
  try {
    const out = await sendEvent(event(), hookConfig(["H", "json", ["audit.completed"]]), sendDeps({ H: slow.url }, { timeoutMs: 60 }));
    assert.deepEqual(out, [{ target: "H", status: "failed", attempts: 3, reason: "timeout" }]);
    assert.equal(slow.seen.length, 3);
  } finally {
    await slow.close();
  }
  const dead = await startServer(() => undefined);
  const url = dead.url;
  await dead.close();
  const out = await sendEvent(event(), hookConfig(["H", "json", ["audit.completed"]]), sendDeps({ H: url }));
  assert.deepEqual(out, [{ target: "H", status: "failed", attempts: 3, reason: "network_error" }]);
});

test("Torus Cloud：TORUS_ENDPOINT と鍵があるときだけ /v1/events に Bearer で送る。202=保存、200=重複、402=プラン外", async () => {
  const srv = await startServer((_r, n, res) => reply(res, n === 1 ? 202 : n === 2 ? 200 : 402, {}));
  try {
    const cfg: CloudConfig = { webhooks: [] };
    const env = { TORUS_API_KEY: "tk_1", TORUS_ENDPOINT: srv.url + "/" };
    const e = event();
    assert.deepEqual(await sendEvent(e, cfg, sendDeps({ TORUS_ENDPOINT: srv.url })), [], "鍵がなければ送らない");
    assert.deepEqual(await sendEvent(e, cfg, sendDeps({ TORUS_API_KEY: "tk_1" })), [], "TORUS_ENDPOINT がなければ送らない");
    assert.deepEqual(await sendEvent(e, null, sendDeps(env)).then((o) => o.length), 1, "cloud.json がなくても、環境変数があれば送る");
    assert.equal(srv.seen.length, 1);
    assert.equal((await sendEvent(e, cfg, sendDeps(env)))[0].status, "duplicate");
    const denied = await sendEvent(e, cfg, sendDeps(env));
    assert.deepEqual(denied, [{ target: "cloud", status: "failed", attempts: 1, httpStatus: 402, reason: "plan_not_included" }]);
    const [first] = srv.seen;
    assert.equal(first.url, "/v1/events");
    assert.equal(first.headers.authorization, "Bearer tk_1");
    assert.equal(first.headers["idempotency-key"], e.event_id);
    assert.deepEqual(JSON.parse(first.body), e);
  } finally {
    await srv.close();
  }
});

test("TORUS_ENDPOINT が決まりに合わなければ（クエリ・フラグメント・認証情報・http）、鍵を送らない", async () => {
  const srv = await startServer((_r, _n, res) => reply(res, 202, {}));
  try {
    const bad = [`${srv.url}?next=evil`, `${srv.url}#frag`, `${srv.url}/?`, srv.url.replace("http://", "http://user:pw@"), "http://example.com", "not a url"];
    for (const endpoint of bad) {
      const out = await sendEvent(event(), null, sendDeps({ TORUS_API_KEY: "tk_1", TORUS_ENDPOINT: endpoint }));
      assert.deepEqual(out, [], endpoint);
    }
    assert.equal(srv.seen.length, 0);
  } finally {
    await srv.close();
  }
});

test("1 つの送り先の失敗が、ほかの送り先を止めない", async () => {
  const bad = await startServer((_r, _n, res) => reply(res, 500, {}));
  const good = await startServer((_r, _n, res) => reply(res, 202, {}));
  try {
    const cfg: CloudConfig = { webhooks: [{ urlEnv: "BAD", format: "json", events: ["audit.completed"] }] };
    const out = await sendEvent(event(), cfg, sendDeps({ BAD: bad.url, TORUS_API_KEY: "k", TORUS_ENDPOINT: good.url }));
    assert.deepEqual(out.map((o) => [o.target, o.status]), [["BAD", "failed"], ["cloud", "sent"]]);
  } finally {
    await bad.close();
    await good.close();
  }
});

test("リダイレクト（3xx）は辿らず、送り直さない失敗にする（署名や鍵を別の宛先へ送らない）", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const other = await startServer((_r, _n, res) => reply(res, 200, {}));
    const srv = await startServer((_r, _n, res) => {
      res.writeHead(status, { Location: other.url });
      res.end();
    });
    try {
      const out = await sendEvent(event(), hookConfig(["H", "json", ["audit.completed"]]), sendDeps({ H: srv.url }));
      assert.deepEqual(out, [{ target: "H", status: "failed", attempts: 1, httpStatus: status, reason: "redirect" }]);
      assert.equal(srv.seen.length, 1, String(status));
      assert.equal(other.seen.length, 0);
    } finally {
      await srv.close();
      await other.close();
    }
  }
});

test("Slack は冪等キーを見ないので、届いたかもしれない失敗（5xx・429・タイムアウト）では送り直さない", async () => {
  for (const status of [500, 503, 429, 408]) {
    const srv = await startServer((_r, _n, res) => reply(res, status, {}));
    try {
      const out = await sendEvent(event(), hookConfig(["S", "slack", ["audit.completed"]]), sendDeps({ S: srv.url }));
      assert.deepEqual(out, [{ target: "S", status: "failed", attempts: 1, httpStatus: status, reason: "http_error" }]);
      assert.equal(srv.seen.length, 1, String(status));
    } finally {
      await srv.close();
    }
  }
  const slow = await startServer(() => undefined);
  try {
    const out = await sendEvent(event(), hookConfig(["S", "slack", ["audit.completed"]]), sendDeps({ S: slow.url }, { timeoutMs: 60 }));
    assert.deepEqual(out, [{ target: "S", status: "failed", attempts: 1, reason: "timeout" }]);
    assert.equal(slow.seen.length, 1);
  } finally {
    await slow.close();
  }
});

test("Slack でも、接続できなかった失敗（要求が届いていない）は送り直す。json の webhook は届いたかもしれない失敗も送り直す", async () => {
  const dead = await startServer(() => undefined);
  const url = dead.url;
  await dead.close();
  const slack = await sendEvent(event(), hookConfig(["S", "slack", ["audit.completed"]]), sendDeps({ S: url }));
  assert.deepEqual(slack, [{ target: "S", status: "failed", attempts: 3, reason: "network_error" }]);
  const flaky = await startServer((_r, n, res) => reply(res, n < 3 ? 503 : 200, {}));
  try {
    const out = await sendEvent(event(), hookConfig(["J", "json", ["audit.completed"]]), sendDeps({ J: flaky.url }));
    assert.deepEqual(out, [{ target: "J", status: "sent", attempts: 3, httpStatus: 200 }]);
  } finally {
    await flaky.close();
  }
});
