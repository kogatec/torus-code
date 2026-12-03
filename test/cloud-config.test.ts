import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CONFIG_ERROR_CODES, checkUrl, cloudConfigPath, describeConfigError, loadCloudConfig, parseCloudConfig, readEndpoint } from "../src/core/cloud-config.ts";
import { dictionary, setLang, type Lang } from "../src/core/i18n.ts";
import { tmpDir } from "./helpers.ts";

const VALID = {
  webhooks: [
    { url_env: "TORUS_SLACK_WEBHOOK_URL", format: "slack", events: ["audit.completed"] },
    { url_env: "TORUS_WEBHOOK_URL", format: "json", events: ["audit.completed", "check.completed", "audit.completed"] },
  ],
};

function codes(text: string): string[] {
  const r = parseCloudConfig(text);
  assert.equal(r.kind, "invalid");
  return r.kind === "invalid" ? r.errors.map((e) => `${e.code}@${e.path}`) : [];
}
const hookWith = (urlEnv: string) => JSON.stringify({ webhooks: [{ url_env: urlEnv, format: "json", events: ["audit.completed"] }] });

test("約束どおりの設定を型付きで返す（重複するイベントは整える）", () => {
  const r = parseCloudConfig(JSON.stringify(VALID));
  assert.equal(r.kind, "ok");
  if (r.kind !== "ok") return;
  assert.deepEqual(r.config.webhooks[0], { urlEnv: "TORUS_SLACK_WEBHOOK_URL", format: "slack", events: ["audit.completed"] });
  assert.deepEqual(r.config.webhooks[1].events, ["audit.completed", "check.completed"]);
});

test("空のオブジェクトは webhook なし", () => {
  assert.deepEqual(parseCloudConfig("{}"), { kind: "ok", config: { webhooks: [] } });
});

test("ファイルがなければ「設定なし」、あれば読む、壊れていれば理由つき", () => {
  const root = tmpDir();
  assert.deepEqual(loadCloudConfig(root), { kind: "absent" });
  fs.mkdirSync(path.dirname(cloudConfigPath(root)), { recursive: true });
  fs.writeFileSync(cloudConfigPath(root), JSON.stringify(VALID));
  assert.equal(loadCloudConfig(root).kind, "ok");
  fs.writeFileSync(cloudConfigPath(root), "{ not json");
  const bad = loadCloudConfig(root);
  assert.equal(bad.kind, "invalid");
  assert.equal(bad.kind === "invalid" && bad.errors[0].code, "invalid_json");
});

test("endpoint はもう書けない（コミットされる設定で鍵の送り先を決めさせない）", () => {
  assert.deepEqual(codes(JSON.stringify({ endpoint: "https://evil.example.com", webhooks: [] })), ["endpoint_moved@endpoint"]);
  assert.deepEqual(codes(JSON.stringify({ endpoint: 5 })), ["endpoint_moved@endpoint"]);
  assert.deepEqual(codes(JSON.stringify({ extra: 1, license_server: "https://a.example" })), ["unknown_key@extra", "unknown_key@license_server"]);
});

test("知らない format・events・キーは理由つきのエラー", () => {
  assert.deepEqual(codes(JSON.stringify({ webhooks: [{ url_env: "TORUS_X", format: "teams", events: ["audit.completed"] }] })), ["unknown_format@webhooks[0].format"]);
  assert.deepEqual(codes(JSON.stringify({ webhooks: [{ url_env: "TORUS_X", format: "json", events: ["audit.completed", "deploy.done"] }] })), ["unknown_event@webhooks[0].events[1]"]);
  assert.deepEqual(codes(JSON.stringify({ webhooks: [{ url_env: "TORUS_X", format: "json", events: [], secret: "s" }] })), ["unknown_key@webhooks[0].secret", "invalid_type@webhooks[0].events"]);
});

test("url_env は TORUS_ で始まる名前だけ。URL・無関係な変数・秘密の変数は誤り", () => {
  for (const bad of ["https://hooks.slack.com/services/T/B/X", "HOME", "AWS_SECRET_ACCESS_KEY", "torus_lower", "TORUS_", "TORUS-X", "TORUS_API_KEY", "TORUS_ENDPOINT", "TORUS_WEBHOOK_SECRET"]) {
    assert.deepEqual(codes(hookWith(bad)), ["invalid_env_name@webhooks[0].url_env"], bad);
  }
  for (const good of ["TORUS_WEBHOOK_URL", "TORUS_SLACK_WEBHOOK_URL", "TORUS_X1"]) assert.equal(parseCloudConfig(hookWith(good)).kind, "ok", good);
});

test("URL の決まり：https のみ（localhost・127.0.0.1 の http は可）、認証情報・クエリ・フラグメントなし", () => {
  assert.equal(checkUrl("http://127.0.0.1:8787"), null);
  assert.equal(checkUrl("http://localhost:3000/api"), null);
  assert.equal(checkUrl("https://cloud.example.com/api"), null);
  assert.equal(checkUrl("http://cloud.example.com"), "scheme");
  assert.equal(checkUrl("http://127.0.0.1.evil.example"), "scheme");
  assert.equal(checkUrl("ftp://cloud.example.com"), "scheme");
  assert.equal(checkUrl("https://user:pw@cloud.example.com"), "credentials");
  assert.equal(checkUrl("https://user@cloud.example.com"), "credentials");
  for (const q of ["https://cloud.example.com/api?x=1", "https://cloud.example.com/api?", "https://cloud.example.com/api#f", "https://cloud.example.com/api#", "http://127.0.0.1:1/?"]) {
    assert.equal(checkUrl(q), "query", q);
  }
  assert.equal(checkUrl("not a url"), "invalid");
});

test("TORUS_ENDPOINT：環境変数だけから読み、末尾の / を落とし、決まりに合わないものは理由つきで拒む", () => {
  assert.deepEqual(readEndpoint({}), { kind: "none" });
  assert.deepEqual(readEndpoint({ TORUS_ENDPOINT: "  " }), { kind: "none" });
  assert.deepEqual(readEndpoint({ TORUS_ENDPOINT: "https://h.example/api/" }), { kind: "ok", endpoint: "https://h.example/api" });
  assert.deepEqual(readEndpoint({ TORUS_ENDPOINT: "https://h.example/api?x=1" }), { kind: "invalid", reason: "query" });
  assert.deepEqual(readEndpoint({ TORUS_ENDPOINT: "https://h.example/api#" }), { kind: "invalid", reason: "query" });
  assert.deepEqual(readEndpoint({ TORUS_ENDPOINT: "http://h.example" }), { kind: "invalid", reason: "scheme" });
});

test("型の違い・トップが配列などは理由つきのエラー", () => {
  assert.deepEqual(codes("[]"), ["not_object@"]);
  assert.deepEqual(codes(JSON.stringify({ webhooks: {} })), ["invalid_type@webhooks"]);
  assert.deepEqual(codes(JSON.stringify({ webhooks: ["x"] })), ["invalid_type@webhooks[0]"]);
});

test("JSON の誤りは行と列だけを出し、ファイルの断片（秘密になりうる）は出さない", () => {
  const text = '{\n  "webhooks": [],\n  "token": "SECRET-FRAGMENT" oops\n}';
  const r = parseCloudConfig(text);
  assert.equal(r.kind, "invalid");
  if (r.kind !== "invalid") return;
  assert.equal(r.errors[0].code, "invalid_json");
  assert.match(r.errors[0].detail ?? "", /^\d+:\d+$|^\?$/);
  for (const lang of ["ja", "en"] as Lang[]) {
    setLang(lang);
    try {
      assert.ok(!describeConfigError(r.errors[0]).includes("SECRET-FRAGMENT"));
    } finally {
      setLang(null);
    }
  }
});

test("誤りの文言は、すべての種類が ja・en の辞書にある", () => {
  for (const lang of ["ja", "en"] as Lang[]) {
    for (const code of CONFIG_ERROR_CODES) {
      assert.equal(typeof dictionary(lang)[`cloud.config.${code}`], "string", `${lang}: cloud.config.${code}`);
    }
    setLang(lang);
    try {
      assert.ok(describeConfigError({ code: "unknown_key", path: "x" }).includes("x"));
    } finally {
      setLang(null);
    }
  }
});
