import assert from "node:assert/strict";
import { test } from "node:test";
import { GoTrueClient } from "../lib/auth/gotrue.ts";
import { checkApiAccess, checkPageAccess } from "../lib/auth/guard.ts";
import type { AuthResponse } from "../lib/auth/handlers.ts";
import { AuthRejectedError } from "../lib/auth/session.ts";
import { toAuthResponse } from "../lib/http.ts";
import { describeError, type LogEntry } from "../lib/log.ts";
import { checkRepoAccess, handleRepoList, handleRepoRead, type RepoApiDeps } from "../lib/repo-api.ts";
import { StoreError } from "../lib/store.ts";
import { REQUEST_TIMEOUT_MS, repositoryRoleAsUser, SupabaseStore } from "../lib/supabase.ts";
import {
  authUser,
  collect,
  CONFIG,
  fakeJwt,
  FakeAuth,
  githubIdentity,
  HOUR_S,
  NOW_MS,
  NOW_S,
  REFRESH_TOKEN_1,
  sessionJson,
  USER_ID,
  userJson,
} from "./auth-fixtures.ts";

const REPO = "123e4567-e89b-42d3-a456-426614174001";
const FRESH = fakeJwt(NOW_S + HOUR_S);
const EMAIL_ONLY = { identity_id: "x", id: USER_ID, provider: "email", identity_data: { sub: USER_ID } };

// --- 画面の入口 ---
test("page: トークンがなければログインへ、期限が近ければ更新へ（GoTrue には聞かない）", async () => {
  const auth = new FakeAuth();
  const path = `/repos/${REPO}`;
  assert.deepEqual(await checkPageAccess(auth, { tokens: {}, path, nowMs: NOW_MS }, collect()), {
    kind: "redirect",
    location: `/login?next=%2Frepos%2F${REPO}`,
  });
  const expiring = { access: fakeJwt(NOW_S + 10), refresh: REFRESH_TOKEN_1 };
  assert.deepEqual(await checkPageAccess(auth, { tokens: expiring, path, nowMs: NOW_MS }, collect()), {
    kind: "redirect",
    location: `/auth/refresh?next=%2Frepos%2F${REPO}`,
  });
  assert.deepEqual(auth.calls, []);
});

test("page: 期限内なら毎回 GoTrue に確かめる。断られたらログインへ（更新へは送らず、行き来を止める）", async () => {
  const auth = new FakeAuth();
  const ok = await checkPageAccess(auth, { tokens: { access: FRESH }, path: "/", nowMs: NOW_MS }, collect());
  assert.deepEqual(ok, { kind: "signed_in", user: { id: USER_ID, github: authUser().github }, accessToken: FRESH });
  assert.deepEqual(auth.calls, [`user:${FRESH}`]);

  auth.userResult = new AuthRejectedError("session_not_found");
  const rejected = await checkPageAccess(auth, { tokens: { access: FRESH, refresh: REFRESH_TOKEN_1 }, path: "/", nowMs: NOW_MS }, collect());
  assert.deepEqual(rejected, { kind: "redirect", location: "/login" });
});

test("page: GitHub の利用者でなければログインへ（github_required）、届かなければ unavailable（中身は出さない）", async () => {
  const auth = new FakeAuth();
  auth.userResult = authUser([EMAIL_ONLY]);
  assert.deepEqual(await checkPageAccess(auth, { tokens: { access: FRESH }, path: "/", nowMs: NOW_MS }, collect()), {
    kind: "redirect",
    location: "/login?error=github_required",
  });
  auth.userResult = new StoreError("down");
  const logs: LogEntry[] = [];
  assert.deepEqual(await checkPageAccess(auth, { tokens: { access: FRESH }, path: "/", nowMs: NOW_MS }, collect(logs)), { kind: "unavailable" });
  assert.equal(logs[0].msg, "session check failed");
});

// --- API の入口 ---
test("api: JWT なし・断られたら 401、GitHub の利用者でなければ 403、届かなければ 503", async () => {
  const auth = new FakeAuth();
  assert.equal((await checkApiAccess(auth, null, collect())).ok, false);
  assert.deepEqual(auth.calls, []);
  const ok = await checkApiAccess(auth, FRESH, collect());
  assert.equal(ok.ok && ok.user.github.login, "octocat");

  const statusOf = async (result: Error | ReturnType<typeof authUser>): Promise<number> => {
    auth.userResult = result;
    const r = await checkApiAccess(auth, FRESH, collect());
    return r.ok ? 200 : r.result.status;
  };
  assert.equal(await statusOf(new AuthRejectedError("expired")), 401);
  assert.equal(await statusOf(authUser([EMAIL_ONLY])), 403);
  assert.equal(await statusOf(new StoreError("down")), 503);
});

// --- リポジトリの権限 ---
test("repo access: メンバーの役割だけ通す。メンバーでない・知らない役割は 404、形の違う ID は 400（聞かない）、届かなければ 503", async () => {
  const asked: string[] = [];
  const lookup = (role: string | null) => async (repoId: string) => {
    asked.push(repoId);
    return role;
  };
  assert.deepEqual(await checkRepoAccess(lookup("owner"), REPO, collect()), { ok: true, role: "owner" });
  assert.deepEqual(await checkRepoAccess(lookup("member"), REPO, collect()), { ok: true, role: "member" });
  const statusOf = async (r: Awaited<ReturnType<typeof checkRepoAccess>>): Promise<number> => (r.ok ? 200 : r.result.status);
  assert.equal(await statusOf(await checkRepoAccess(lookup(null), REPO, collect())), 404);
  assert.equal(await statusOf(await checkRepoAccess(lookup("viewer"), REPO, collect())), 404);
  const before = asked.length;
  assert.equal(await statusOf(await checkRepoAccess(lookup("owner"), "x' or 1=1", collect())), 400);
  assert.equal(asked.length, before);
  const down = async (): Promise<string | null> => {
    throw new StoreError("down");
  };
  assert.equal(await statusOf(await checkRepoAccess(down, REPO, collect())), 503);
});

/** 呼ばれた順に記録する、リポジトリの読み取りの依存 */
function repoDeps(role: string | null): RepoApiDeps & { calls: string[]; auth: FakeAuth } {
  const calls: string[] = [];
  return {
    calls,
    auth: new FakeAuth(),
    repositoryRole: async (jwt, repoId) => {
      calls.push(`role:${jwt}:${repoId}`);
      return role;
    },
    query: async (jwt, path) => {
      calls.push(`query:${jwt}:${path.split("?")[0]}`);
      return [];
    },
  };
}

test("repo api: 本人 → 権限 → 読み取りの順。断ったところから先は呼ばない（既定は拒否）", async () => {
  const member = repoDeps("member");
  const r = await handleRepoRead(member, "trend", { authorization: `Bearer ${FRESH}`, repoId: REPO }, collect());
  assert.equal(r.status, 200);
  assert.deepEqual(member.auth.calls, [`user:${FRESH}`]);
  assert.deepEqual(member.calls, [`role:${FRESH}:${REPO}`, `query:${FRESH}:events`]);

  const outsider = repoDeps(null);
  const denied = await handleRepoRead(outsider, "allows", { authorization: `Bearer ${FRESH}`, repoId: REPO }, collect());
  assert.deepEqual(denied, { status: 404, body: { error: "not_found", request_id: "req-1" } });
  assert.deepEqual(outsider.calls, [`role:${FRESH}:${REPO}`]); // 中身は読まない

  const anonymous = repoDeps("owner");
  assert.equal((await handleRepoRead(anonymous, "trend", { authorization: null, repoId: REPO }, collect())).status, 401);
  assert.equal((await handleRepoRead(anonymous, "trend", { authorization: "Bearer not-a-jwt", repoId: "../x" }, collect())).status, 401);
  assert.deepEqual([anonymous.auth.calls, anonymous.calls], [[], []]);
});

test("repo api: ログアウト済み（GoTrue が断る）なら、RLS に頼らず 401 で止める", async () => {
  const deps = repoDeps("owner");
  deps.auth.userResult = new AuthRejectedError("session_not_found");
  assert.equal((await handleRepoRead(deps, "trend", { authorization: `Bearer ${FRESH}`, repoId: REPO }, collect())).status, 401);
  assert.deepEqual(deps.calls, []);
});

test("repo list: 読めるリポジトリの一覧（形の違う行は捨てる）。届かなければ 503", async () => {
  const rows = [
    { id: REPO, name: "demo", github_repo: "o/r" },
    { id: "bad", name: "x", github_repo: null },
    { id: "123e4567-e89b-42d3-a456-426614174002", name: "other", github_repo: null },
  ];
  const r = await handleRepoList(async () => rows, collect());
  assert.deepEqual(r.body.repositories, [
    { id: REPO, name: "demo", github_repo: "o/r" },
    { id: "123e4567-e89b-42d3-a456-426614174002", name: "other", github_repo: null },
  ]);
  const down = await handleRepoList(async () => {
    throw new StoreError("down");
  }, collect());
  assert.equal(down.status, 503);
});

// --- GoTrue と Supabase への呼び出し（fetch は偽物） ---
interface Call {
  url: string;
  init: RequestInit;
}
function fakeFetch(respond: (call: Call) => Response): { calls: Call[]; doFetch: typeof fetch } {
  const calls: Call[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { calls, doFetch };
}
const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status });

test("gotrue: PKCE の交換・更新・本人の確認・ログアウトの URL と本文。タイムアウトを付け、リダイレクトには従わない", async () => {
  const { calls, doFetch } = fakeFetch((call) => {
    if (call.url.endsWith("/logout?scope=local")) return new Response(null, { status: 204 });
    if (call.url.endsWith("/user")) return json(userJson());
    return json(sessionJson());
  });
  const client = new GoTrueClient(CONFIG.supabase, doFetch);
  const exchanged = await client.exchangeCode("code-1", "verifier-1");
  assert.equal(exchanged.user.github?.login, "octocat");
  await client.refreshSession(REFRESH_TOKEN_1);
  assert.equal((await client.getUser(FRESH)).id, USER_ID);
  await client.signOut(FRESH);

  assert.deepEqual(calls.map((c) => [c.init.method, c.url]), [
    ["POST", "https://proj.supabase.co/auth/v1/token?grant_type=pkce"],
    ["POST", "https://proj.supabase.co/auth/v1/token?grant_type=refresh_token"],
    ["GET", "https://proj.supabase.co/auth/v1/user"],
    ["POST", "https://proj.supabase.co/auth/v1/logout?scope=local"],
  ]);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { auth_code: "code-1", code_verifier: "verifier-1" });
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { refresh_token: REFRESH_TOKEN_1 });
  const headersOf = (c: Call): Record<string, string> => c.init.headers as Record<string, string>;
  assert.equal(headersOf(calls[0]).apikey, CONFIG.supabase.anonKey);
  assert.equal(headersOf(calls[0]).Authorization, undefined);
  assert.equal(headersOf(calls[2]).Authorization, `Bearer ${FRESH}`);
  for (const c of calls) {
    assert.ok(c.init.signal instanceof AbortSignal);
    assert.equal(c.init.redirect, "error");
  }
  assert.equal(REQUEST_TIMEOUT_MS, 5000);
});

test("gotrue: 4xx は AuthRejectedError、5xx・429・届かない・壊れた JSON・形の違う応答は StoreError", async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    const client = new GoTrueClient(CONFIG.supabase, fakeFetch(() => json({ error_code: "x" }, status)).doFetch);
    await assert.rejects(client.getUser(FRESH), AuthRejectedError, String(status));
  }
  const failing: [string, () => Response][] = [
    ["500", () => json({}, 500)],
    ["429", () => json({}, 429)],
    ["invalid json", () => new Response("not json", { status: 200 })],
    ["unexpected user", () => json({ id: "x" })],
  ];
  for (const [label, respond] of failing) {
    await assert.rejects(new GoTrueClient(CONFIG.supabase, fakeFetch(respond).doFetch).getUser(FRESH), StoreError, label);
  }
  await assert.rejects(new GoTrueClient(CONFIG.supabase, fakeFetch(() => json({ access_token: "x" })).doFetch).exchangeCode("c", "v"), StoreError);
  const unreachable = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  await assert.rejects(new GoTrueClient(CONFIG.supabase, unreachable).refreshSession(REFRESH_TOKEN_1), StoreError);
});

test("gotrue: 壊れた JSON の本文（トークンを含みうる）は、エラーにもログにも入れない", async () => {
  // V8 の解析エラーのメッセージは本文の先頭を含む（"oops eyJhb"... is not valid JSON）
  const client = new GoTrueClient(CONFIG.supabase, fakeFetch(() => new Response(`oops ${FRESH}`, { status: 200 })).doFetch);
  await assert.rejects(client.getUser(FRESH), (err: unknown) => {
    assert.ok(err instanceof StoreError);
    assert.ok(!JSON.stringify(describeError(err)).includes(FRESH.slice(0, 5)), "本文の一部がログに出る");
    return true;
  });
});

test("supabase: upsert_profile はサービスロールで、repository_role は利用者の JWT で呼ぶ", async () => {
  const { calls, doFetch } = fakeFetch((call) => (call.url.endsWith("upsert_profile") ? json(true) : json("owner")));
  const store = new SupabaseStore(CONFIG.supabase, doFetch);
  const created = await store.upsertProfile({ userId: USER_ID, githubId: 583231, githubLogin: "octocat", displayName: null, avatarUrl: null });
  assert.equal(created, true);
  assert.equal(calls[0].url, "https://proj.supabase.co/rest/v1/rpc/upsert_profile");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, `Bearer ${CONFIG.supabase.serviceRoleKey}`);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    p_profile: { id: USER_ID, github_id: 583231, github_login: "octocat", display_name: null, avatar_url: null },
  });

  assert.equal(await repositoryRoleAsUser(CONFIG.supabase, FRESH, REPO, doFetch), "owner");
  assert.equal(calls[1].url, "https://proj.supabase.co/rest/v1/rpc/repository_role");
  assert.deepEqual(calls[1].init.headers, { apikey: CONFIG.supabase.anonKey, Authorization: `Bearer ${FRESH}`, "Content-Type": "application/json" });
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { p_repo: REPO });
  assert.equal(await repositoryRoleAsUser(CONFIG.supabase, FRESH, REPO, fakeFetch(() => json(null)).doFetch), null);
  await assert.rejects(repositoryRoleAsUser(CONFIG.supabase, FRESH, REPO, fakeFetch(() => json({}, 401)).doFetch), StoreError);
});

// --- Response への変換 ---
test("http: リダイレクトは 303 で Set-Cookie をすべて付け、キャッシュさせない。エラーは JSON と request_id だけ", async () => {
  const redirect: AuthResponse = { kind: "redirect", location: "https://cloud.example.com/", cookies: ["a=1; Path=/", "b=2; Path=/"] };
  const res = toAuthResponse(redirect);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "https://cloud.example.com/");
  assert.deepEqual(res.headers.getSetCookie(), ["a=1; Path=/", "b=2; Path=/"]);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");

  const error = toAuthResponse({ kind: "error", status: 403, error: "forbidden", requestId: "req-1" });
  assert.equal(error.status, 403);
  assert.deepEqual(await error.json(), { error: "forbidden", request_id: "req-1" });
});

test("fixtures: GitHub の identity の試験データは GoTrue の形（id と sub が同じ）", () => {
  const identity = githubIdentity();
  assert.equal(identity.id, (identity.identity_data as Record<string, unknown>).sub);
});
