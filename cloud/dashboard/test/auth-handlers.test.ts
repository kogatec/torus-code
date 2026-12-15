import assert from "node:assert/strict";
import { test } from "node:test";
import { codeChallenge, decodeFlowCookie } from "../lib/auth/flow.ts";
import { handleCallback, handleLoginStart, handleLogout, handleRefresh, isSameOrigin, REFRESH_COOKIE_MAX_AGE_S, type AuthResponse } from "../lib/auth/handlers.ts";
import { AuthRejectedError } from "../lib/auth/session.ts";
import type { LogEntry } from "../lib/log.ts";
import { StoreError } from "../lib/store.ts";
import {
  authUser,
  collect,
  CONFIG,
  cookieValue,
  fakeJwt,
  findCookie,
  HOUR_S,
  makeDeps,
  NOW_S,
  REFRESH_TOKEN_1,
  REFRESH_TOKEN_2,
  session,
  USER_ID,
} from "./auth-fixtures.ts";

const CODE = "0b7e1a4c-6f1d-4c55-9d4b-3c2f6a1e8b90";
const FLOW = "__Host-torus-oauth";
const ACCESS = "__Host-torus-access";
const REFRESH = "__Host-torus-refresh";

function redirect(r: AuthResponse): { location: string; cookies: string[] } {
  assert.equal(r.kind, "redirect");
  return r.kind === "redirect" ? r : { location: "", cookies: [] };
}

/** ログインを始め、そのときの Cookie と state を返す（コールバックの試験の準備） */
function startLogin(deps: ReturnType<typeof makeDeps>, next = "/repos/x"): { flowValue: string; state: string; verifier: string } {
  const started = redirect(handleLoginStart(deps, new URLSearchParams({ next })));
  const flowValue = cookieValue(started.cookies[0]);
  const flow = decodeFlowCookie(flowValue);
  assert.ok(flow !== null);
  return { flowValue, state: flow?.state ?? "", verifier: flow?.verifier ?? "" };
}

// --- ログインの開始 ---
test("login start: flow の Cookie（HttpOnly・Secure・SameSite=Lax・10分）を置き、Supabase の authorize へ送る", () => {
  const deps = makeDeps();
  const r = redirect(handleLoginStart(deps, new URLSearchParams({ next: "/repos/x" })));
  const url = new URL(r.location);
  assert.equal(`${url.origin}${url.pathname}`, "https://proj.supabase.co/auth/v1/authorize");
  assert.equal(r.cookies.length, 1);
  assert.match(r.cookies[0], /^__Host-torus-oauth=[A-Za-z0-9_-]+; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
  const flow = decodeFlowCookie(cookieValue(r.cookies[0]));
  assert.equal(flow?.next, "/repos/x");
  assert.equal(url.searchParams.get("code_challenge"), codeChallenge(flow?.verifier ?? ""));
  assert.equal(new URL(url.searchParams.get("redirect_to") ?? "").searchParams.get("state"), flow?.state);
});

test("login start: 戻り先がほかのオリジンなら / にする（オープンリダイレクトにしない）", () => {
  const deps = makeDeps();
  for (const next of ["//evil.example/x", "https://evil.example", "/\\evil.example"]) {
    const r = redirect(handleLoginStart(deps, new URLSearchParams({ next })));
    assert.equal(decodeFlowCookie(cookieValue(r.cookies[0]))?.next, "/", next);
  }
});

// --- コールバック ---
test("callback: state が合えば code を verifier と換え、profiles に登録し、セッションの Cookie を付けて戻り先へ", async () => {
  const deps = makeDeps();
  const { flowValue, state, verifier } = startLogin(deps);
  const logs: LogEntry[] = [];
  const r = redirect(await handleCallback(deps, new URLSearchParams({ code: CODE, state }), new Map([[FLOW, flowValue]]), collect(logs)));

  assert.equal(r.location, "https://cloud.example.com/repos/x");
  assert.deepEqual(deps.auth.calls, [`exchange:${CODE}:${verifier}`]);
  assert.deepEqual(deps.profiles.upserts, [
    { userId: USER_ID, githubId: 583231, githubLogin: "octocat", displayName: "The Octocat", avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4" },
  ]);
  const issued = session();
  assert.equal(findCookie(r.cookies, FLOW), `${FLOW}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`);
  assert.equal(findCookie(r.cookies, ACCESS), `${ACCESS}=${issued.accessToken}; Path=/; Max-Age=${HOUR_S}; HttpOnly; SameSite=Lax; Secure`);
  assert.equal(findCookie(r.cookies, REFRESH), `${REFRESH}=${REFRESH_TOKEN_1}; Path=/; Max-Age=${REFRESH_COOKIE_MAX_AGE_S}; HttpOnly; SameSite=Lax; Secure`);
  assert.deepEqual(logs.map((l) => [l.msg, l.user_id]), [["user signed up", USER_ID]]);
  const logText = JSON.stringify(logs);
  for (const secret of [CODE, state, verifier, issued.accessToken, REFRESH_TOKEN_1]) assert.ok(!logText.includes(secret), "秘密はログに出さない");
});

test("callback: 2回目のログインは更新として記録する（同じ利用者の profiles を作り直さない）", async () => {
  const deps = makeDeps();
  deps.profiles.known.add(USER_ID);
  const { flowValue, state } = startLogin(deps);
  const logs: LogEntry[] = [];
  await handleCallback(deps, new URLSearchParams({ code: CODE, state }), new Map([[FLOW, flowValue]]), collect(logs));
  assert.deepEqual(logs.map((l) => l.msg), ["user signed in"]);
});

test("callback: state が違う・ない、flow の Cookie がない、code の形が違うときは交換せず、セッションの Cookie を付けない", async () => {
  const deps = makeDeps();
  const { flowValue, state } = startLogin(deps);
  const wrongState = `${state.slice(0, -1)}${state.endsWith("A") ? "B" : "A"}`;
  const cases: [URLSearchParams, Map<string, string>][] = [
    [new URLSearchParams({ code: CODE, state: wrongState }), new Map([[FLOW, flowValue]])],
    [new URLSearchParams({ code: CODE }), new Map([[FLOW, flowValue]])],
    [new URLSearchParams({ code: CODE, state }), new Map()],
    [new URLSearchParams({ code: "a;b c", state }), new Map([[FLOW, flowValue]])],
    [new URLSearchParams({ state }), new Map([[FLOW, flowValue]])],
  ];
  for (const [search, cookies] of cases) {
    const r = redirect(await handleCallback(deps, search, cookies, collect()));
    assert.match(r.location, /^https:\/\/cloud\.example\.com\/login\?error=retry/, search.toString());
    assert.deepEqual(r.cookies, [`${FLOW}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`]);
  }
  assert.deepEqual(deps.auth.calls, []);
  assert.equal(deps.profiles.upserts.length, 0);
});

test("callback: GitHub で拒否されたら denied、ほかの error は retry。交換しない", async () => {
  const deps = makeDeps();
  const { flowValue, state } = startLogin(deps);
  const denied = redirect(await handleCallback(deps, new URLSearchParams({ error: "access_denied", state }), new Map([[FLOW, flowValue]]), collect()));
  assert.equal(denied.location, "https://cloud.example.com/login?error=denied&next=%2Frepos%2Fx");
  const logs: LogEntry[] = [];
  const other = redirect(await handleCallback(deps, new URLSearchParams({ error: "<script>" }), new Map(), collect(logs)));
  assert.equal(other.location, "https://cloud.example.com/login?error=retry");
  assert.equal(logs[0].error, "unknown"); // 外から来た値をそのままログに出さない
  assert.deepEqual(deps.auth.calls, []);
});

test("callback: 交換を断られたら retry、Supabase に届かなければ unavailable", async () => {
  for (const [error, expected] of [
    [new AuthRejectedError("used"), "retry"],
    [new StoreError("down"), "unavailable"],
  ] as const) {
    const deps = makeDeps();
    deps.auth.exchangeResult = error;
    const { flowValue, state } = startLogin(deps);
    const r = redirect(await handleCallback(deps, new URLSearchParams({ code: CODE, state }), new Map([[FLOW, flowValue]]), collect()));
    assert.match(r.location, new RegExp(`/login\\?error=${expected}`));
    assert.equal(findCookie(r.cookies, ACCESS), undefined);
    assert.equal(deps.profiles.upserts.length, 0);
  }
});

test("callback: GitHub の identity のない利用者は登録せず、作られたセッションを捨てる（github_required）", async () => {
  const deps = makeDeps();
  const emailOnly = { identity_id: "x", id: USER_ID, provider: "email", identity_data: { sub: USER_ID } };
  deps.auth.exchangeResult = { ...session(), user: authUser([emailOnly]) };
  const { flowValue, state } = startLogin(deps);
  const r = redirect(await handleCallback(deps, new URLSearchParams({ code: CODE, state }), new Map([[FLOW, flowValue]]), collect()));
  assert.match(r.location, /\/login\?error=github_required/);
  assert.equal(findCookie(r.cookies, ACCESS), undefined);
  assert.equal(deps.profiles.upserts.length, 0);
  assert.deepEqual(deps.auth.calls.at(-1), `signout:${session().accessToken}`);
});

test("callback: profiles に入れられなければ、セッションを捨てて unavailable（Cookie は付けない）", async () => {
  const deps = makeDeps();
  deps.profiles.isDown = true;
  const { flowValue, state } = startLogin(deps);
  const r = redirect(await handleCallback(deps, new URLSearchParams({ code: CODE, state }), new Map([[FLOW, flowValue]]), collect()));
  assert.match(r.location, /\/login\?error=unavailable/);
  assert.equal(findCookie(r.cookies, ACCESS), undefined);
  assert.equal(findCookie(r.cookies, REFRESH), undefined);
  assert.deepEqual(deps.auth.calls.at(-1), `signout:${session().accessToken}`);
});

// --- セッションの更新 ---
test("refresh: 新しいトークンの Cookie を付けて戻り先へ", async () => {
  const deps = makeDeps();
  const r = redirect(await handleRefresh(deps, new URLSearchParams({ next: "/repos/x" }), new Map([[REFRESH, REFRESH_TOKEN_1]]), collect()));
  assert.equal(r.location, "https://cloud.example.com/repos/x");
  assert.deepEqual(deps.auth.calls, [`refresh:${REFRESH_TOKEN_1}`]);
  assert.ok(findCookie(r.cookies, REFRESH)?.startsWith(`${REFRESH}=${REFRESH_TOKEN_2};`));
  assert.ok(findCookie(r.cookies, ACCESS)?.startsWith(`${ACCESS}=${fakeJwt(NOW_S + 2 * HOUR_S)};`));
});

test("refresh: リフレッシュトークンがない・断られたら Cookie を消してログインへ。届かなければ Cookie は残す", async () => {
  const cleared = [`${ACCESS}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`, `${REFRESH}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`];
  const none = redirect(await handleRefresh(makeDeps(), new URLSearchParams({ next: "/repos/x" }), new Map(), collect()));
  assert.deepEqual(none, { location: "https://cloud.example.com/login?next=%2Frepos%2Fx", cookies: cleared, kind: "redirect" });

  const rejected = makeDeps();
  rejected.auth.refreshResult = new AuthRejectedError("revoked");
  const r1 = redirect(await handleRefresh(rejected, new URLSearchParams(), new Map([[REFRESH, REFRESH_TOKEN_1]]), collect()));
  assert.deepEqual(r1.cookies, cleared);
  assert.equal(r1.location, "https://cloud.example.com/login");

  const down = makeDeps();
  down.auth.refreshResult = new StoreError("down");
  const r2 = redirect(await handleRefresh(down, new URLSearchParams(), new Map([[REFRESH, REFRESH_TOKEN_1]]), collect()));
  assert.equal(r2.location, "https://cloud.example.com/login?error=unavailable");
  assert.deepEqual(r2.cookies, []);
});

test("refresh: 戻り先を細工しても APP_URL の外へは送らない（オープンリダイレクトの再現）", async () => {
  const deps = makeDeps();
  const r = redirect(await handleRefresh(deps, new URLSearchParams({ next: "/.//evil.example/x" }), new Map([[REFRESH, REFRESH_TOKEN_1]]), collect()));
  assert.equal(new URL(r.location).origin, CONFIG.appOrigin);
});

test("refresh・callback: 発行されたトークンがすぐ切れる（JWT の期限が短い・時計のずれ）なら、画面と更新を行き来させずに止める", async () => {
  const soon = fakeJwt(NOW_S + 30); // 画面は残り 60 秒以下を「更新」と判断する
  const refreshing = makeDeps();
  refreshing.auth.refreshResult = session({ access_token: soon });
  const r = redirect(await handleRefresh(refreshing, new URLSearchParams({ next: "/repos/x" }), new Map([[REFRESH, REFRESH_TOKEN_1]]), collect()));
  assert.equal(r.location, `${CONFIG.appOrigin}/login?error=unavailable&next=%2Frepos%2Fx`);
  assert.deepEqual(r.cookies.map((c) => c.split(";")[0]), [`${ACCESS}=`, `${REFRESH}=`]);
  assert.deepEqual(refreshing.auth.calls, [`refresh:${REFRESH_TOKEN_1}`, `signout:${soon}`]);

  const signingIn = makeDeps();
  signingIn.auth.exchangeResult = session({ access_token: soon });
  const { flowValue, state } = startLogin(signingIn);
  const c = redirect(await handleCallback(signingIn, new URLSearchParams({ code: CODE, state }), new Map([[FLOW, flowValue]]), collect()));
  assert.match(c.location, /\/login\?error=unavailable/);
  assert.equal(findCookie(c.cookies, ACCESS), undefined);
  assert.equal(signingIn.profiles.upserts.length, 0);
});

test("refresh: 形の違うリフレッシュトークンは送らない", async () => {
  const deps = makeDeps();
  await handleRefresh(deps, new URLSearchParams(), new Map([[REFRESH, "a;b"]]), collect());
  assert.deepEqual(deps.auth.calls, []);
});

// --- ログアウト ---
const SAME_ORIGIN = { origin: "https://cloud.example.com", fetchSite: "same-origin" };

test("logout: ほかのオリジンからの POST は 403 で、何も変えない", async () => {
  const deps = makeDeps();
  const cookies = new Map([[ACCESS, fakeJwt(NOW_S + HOUR_S)]]);
  for (const request of [{ origin: "https://evil.example", fetchSite: "cross-site" }, { origin: "null", fetchSite: null }, { origin: null, fetchSite: "cross-site" }, { origin: null, fetchSite: null }]) {
    const r = await handleLogout(deps, request, cookies, collect());
    assert.deepEqual(r, { kind: "error", status: 403, error: "forbidden", requestId: "req-1" });
  }
  assert.deepEqual(deps.auth.calls, []);
  assert.equal(isSameOrigin({ origin: null, fetchSite: "same-origin" }, "https://cloud.example.com"), true);
});

test("logout: このセッションを Supabase 側で終え、Cookie を消してログイン画面へ", async () => {
  const deps = makeDeps();
  const access = fakeJwt(NOW_S + HOUR_S);
  const r = redirect(await handleLogout(deps, SAME_ORIGIN, new Map([[ACCESS, access], [REFRESH, REFRESH_TOKEN_1]]), collect()));
  assert.deepEqual(deps.auth.calls, [`signout:${access}`]);
  assert.equal(r.location, "https://cloud.example.com/login?logged_out=1");
  assert.deepEqual(r.cookies.map((c) => c.split(";")[0]), [`${ACCESS}=`, `${REFRESH}=`]);
});

test("logout: アクセストークンが切れていれば更新してから終える。失敗しても Cookie は消す", async () => {
  const deps = makeDeps();
  const r = redirect(await handleLogout(deps, SAME_ORIGIN, new Map([[ACCESS, fakeJwt(NOW_S - 1)], [REFRESH, REFRESH_TOKEN_1]]), collect()));
  assert.deepEqual(deps.auth.calls, [`refresh:${REFRESH_TOKEN_1}`, `signout:${fakeJwt(NOW_S + 2 * HOUR_S)}`]);
  assert.equal(r.cookies.length, 2);

  const failing = makeDeps();
  failing.auth.signOutError = new StoreError("down");
  const logs: LogEntry[] = [];
  const r2 = redirect(await handleLogout(failing, SAME_ORIGIN, new Map([[ACCESS, fakeJwt(NOW_S + HOUR_S)]]), collect(logs)));
  assert.equal(r2.location, "https://cloud.example.com/login?logged_out=1");
  assert.equal(r2.cookies.length, 2);
  assert.equal(logs[0].msg, "sign-out failed");
});

test("handlers: 想定外のエラー（バグ）は飲み込まずに投げ直す", async () => {
  const deps = makeDeps();
  deps.auth.exchangeResult = new TypeError("bug");
  const { flowValue, state } = startLogin(deps);
  await assert.rejects(handleCallback(deps, new URLSearchParams({ code: CODE, state }), new Map([[FLOW, flowValue]]), collect()), TypeError);
});
