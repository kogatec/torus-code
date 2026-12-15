import assert from "node:assert/strict";
import { test } from "node:test";
import { cookieNames, expiredCookie, MAX_COOKIE_BYTES, parseCookieHeader, serializeCookie, UnsafeCookieError } from "../lib/auth/cookies.ts";
import {
  authorizeUrl,
  codeChallenge,
  decodeFlowCookie,
  encodeFlowCookie,
  isLoginError,
  loginPath,
  newLoginFlow,
  readState,
  refreshPath,
  safeNextPath,
  stateMatches,
} from "../lib/auth/flow.ts";
import { cookieTokens, jwtExpiresAt, nextSessionStep, parseAuthUser, parseSession, REFRESH_MARGIN_MS } from "../lib/auth/session.ts";
import { checkAuthEnv, checkSupabaseEnv } from "../lib/config.ts";
import { CONFIG, fakeJwt, githubIdentity, HOUR_S, NOW_MS, NOW_S, REFRESH_TOKEN_1, sequenceRandom, sessionJson, USER_ID, userJson } from "./auth-fixtures.ts";

// --- 設定 ---
const SUPABASE_ENV = { SUPABASE_URL: "https://proj.supabase.co/", SUPABASE_ANON_KEY: "a", SUPABASE_SERVICE_ROLE_KEY: "s" };

test("config: APP_URL は https の origin（http は localhost だけ）。Secure と URL の形をそろえる", () => {
  const ok = checkAuthEnv({ ...SUPABASE_ENV, APP_URL: "https://cloud.example.com/" });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.config?.appOrigin, "https://cloud.example.com");
  assert.equal(ok.config?.secureCookies, true);
  assert.equal(ok.config?.supabase.url, "https://proj.supabase.co"); // 末尾の / を落とす

  const local = checkAuthEnv({ ...SUPABASE_ENV, APP_URL: "http://localhost:3000" });
  assert.equal(local.config?.secureCookies, false);
  assert.equal(local.config?.appOrigin, "http://localhost:3000");
  assert.equal(checkAuthEnv({ ...SUPABASE_ENV, SUPABASE_URL: "http://127.0.0.1:54321", APP_URL: "http://[::1]:3000" }).problems.length, 0);
});

test("config: 欠け・http・パスつき・資格情報つきは断り、problems に値を出さない", () => {
  assert.deepEqual(checkAuthEnv(SUPABASE_ENV).problems, ["APP_URL is not set"]);
  for (const bad of ["http://cloud.example.com", "https://cloud.example.com/app", "https://u:p@cloud.example.com", "https://x.com/?a=1", "cloud.example.com"]) {
    const r = checkAuthEnv({ ...SUPABASE_ENV, APP_URL: bad });
    assert.equal(r.config, null, bad);
    assert.equal(r.problems.length, 1, bad);
    assert.ok(!r.problems[0].includes(bad), "値は problems に出さない");
  }
  const plainSupabase = checkAuthEnv({ ...SUPABASE_ENV, SUPABASE_URL: "http://proj.supabase.co", APP_URL: "https://cloud.example.com" });
  assert.equal(plainSupabase.config, null); // トークンを平文で送らない
  assert.deepEqual(checkAuthEnv({}).problems.length, 4); // Supabase の3つと APP_URL をまとめて
});

test("config: SUPABASE_URL は、どの入口（API も）でも検証してそろえる。http のホストへは鍵もトークンも送らない", () => {
  const keys = { SUPABASE_ANON_KEY: "a", SUPABASE_SERVICE_ROLE_KEY: "s" };
  assert.equal(checkSupabaseEnv({ ...keys, SUPABASE_URL: "https://proj.supabase.co/" }).config?.url, "https://proj.supabase.co");
  assert.equal(checkSupabaseEnv({ ...keys, SUPABASE_URL: "http://127.0.0.1:54321" }).config?.url, "http://127.0.0.1:54321");
  for (const bad of ["http://proj.supabase.co", "https://proj.supabase.co/rest", "u"]) {
    const r = checkSupabaseEnv({ ...keys, SUPABASE_URL: bad });
    assert.equal(r.config, null, bad);
    assert.ok(!r.problems.join(" ").includes(bad), "値は problems に出さない");
  }
});

// --- Cookie ---
test("cookies: https は __Host- と Secure、localhost の http は付けない。HttpOnly・SameSite=Lax・Path=/ は常に", () => {
  assert.deepEqual(cookieNames(true), { flow: "__Host-torus-oauth", access: "__Host-torus-access", refresh: "__Host-torus-refresh" });
  assert.deepEqual(cookieNames(false), { flow: "torus-oauth", access: "torus-access", refresh: "torus-refresh" });
  assert.equal(serializeCookie({ name: "__Host-a", value: "v", maxAgeSeconds: 60 }, true), "__Host-a=v; Path=/; Max-Age=60; HttpOnly; SameSite=Lax; Secure");
  assert.equal(serializeCookie({ name: "a", value: "v", maxAgeSeconds: 60 }, false), "a=v; Path=/; Max-Age=60; HttpOnly; SameSite=Lax");
  assert.equal(expiredCookie("a", false), "a=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
});

test("cookies: ヘッダーを壊す値と、大きすぎる値は投げる", () => {
  for (const value of ["a;b", "a b", "a,b", "a\r\nSet-Cookie: x=y", 'a"b', "a\\b"]) {
    assert.throws(() => serializeCookie({ name: "a", value, maxAgeSeconds: 1 }, true), UnsafeCookieError, JSON.stringify(value));
  }
  assert.throws(() => serializeCookie({ name: "a", value: "x".repeat(MAX_COOKIE_BYTES), maxAgeSeconds: 1 }, true), UnsafeCookieError);
});

test("cookies: Cookie ヘッダーの読み取り。同じ名前は最初のもの、形の違う欠片は飛ばす", () => {
  const map = parseCookieHeader("a=1; b=2=3;  c = 4 ; junk; =5; a=9");
  assert.deepEqual([...map], [["a", "1"], ["b", "2=3"], ["c", "4"]]);
  assert.equal(parseCookieHeader(null).size, 0);
});

// --- ログインの手続き（PKCE・state・戻り先） ---
test("flow: S256 は RFC 7636 の例と一致する", () => {
  assert.equal(codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("flow: state と verifier は別々の 43 文字。authorize の URL に state 入りの戻り先と challenge を入れる", () => {
  const flow = newLoginFlow("/repos/x", sequenceRandom());
  assert.match(flow.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(flow.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(flow.state, flow.verifier);
  const url = new URL(authorizeUrl(CONFIG, flow));
  assert.equal(`${url.origin}${url.pathname}`, "https://proj.supabase.co/auth/v1/authorize");
  assert.equal(url.searchParams.get("provider"), "github");
  assert.equal(url.searchParams.get("code_challenge"), codeChallenge(flow.verifier));
  assert.equal(url.searchParams.get("code_challenge_method"), "s256");
  assert.equal(url.searchParams.get("redirect_to"), `https://cloud.example.com/auth/callback?state=${flow.state}`);
  assert.ok(!url.toString().includes(flow.verifier), "verifier は URL に出さない");
});

test("flow: Cookie の値は往復でき、書き換えや別の形は null", () => {
  const flow = newLoginFlow("/repos/x?tab=1", sequenceRandom());
  const value = encodeFlowCookie(flow);
  assert.match(value, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeFlowCookie(value), flow);
  const forge = (o: object): string => Buffer.from(JSON.stringify(o)).toString("base64url");
  assert.equal(decodeFlowCookie(undefined), null);
  assert.equal(decodeFlowCookie("not base64!"), null);
  assert.equal(decodeFlowCookie(forge({ ...flow, v: 2 })), null);
  assert.equal(decodeFlowCookie(forge({ v: 1, ...flow, state: "short" })), null);
  assert.equal(decodeFlowCookie(forge({ v: 1, ...flow, next: "//evil.example" })), null);
  assert.equal(decodeFlowCookie(forge({ v: 1, ...flow, verifier: 1 })), null);
  assert.equal(decodeFlowCookie("A".repeat(2000)), null);
});

test("flow: state は定数時間で比べ、形の違う値は null", () => {
  const { state } = newLoginFlow("/", sequenceRandom());
  assert.equal(stateMatches(state, state), true);
  assert.equal(stateMatches(state, `${state.slice(0, -1)}x`), false);
  assert.equal(stateMatches(state, state.slice(1)), false);
  assert.equal(stateMatches(state, null), false);
  assert.equal(readState(state), state);
  assert.equal(readState("x".repeat(44)), null);
  assert.equal(readState(null), null);
});

test("flow: 戻り先は同じオリジンのパスだけ。ほかは /", () => {
  const good: [string, string][] = [
    ["/repos/123", "/repos/123"],
    ["/repos/123?tab=allows", "/repos/123?tab=allows"],
    ["/a/../b", "/b"],
  ];
  for (const [raw, expected] of good) assert.equal(safeNextPath(raw), expected, raw);
  const bad = ["//evil.example", "/\\evil.example", "https://evil.example/", "javascript:alert(1)", "evil", "", "/\tx", "/login", "/login?next=/x", "/auth/logout", "/auth", "/x/../auth/github", "/%2e%2e/auth/refresh", `/${"a".repeat(600)}`];
  for (const raw of bad) assert.equal(safeNextPath(raw), "/", raw);
  assert.equal(safeNextPath(null), "/");
});

test("flow: 正規化で . や .. が消えたあとにできる // も通さない（オープンリダイレクトの再現）", () => {
  for (const raw of ["/.//evil.example", "/%2e//evil.example", "/a/..//evil.example", "/././/evil.example/x?y=1"]) {
    assert.equal(safeNextPath(raw), "/", raw);
  }
  // 通したものは、もう一度通しても変わらない（Cookie から読み直すときの照合が崩れない）
  for (const raw of ["/repos/1?x=2", "/a/../b", "/.//evil.example", "/%2e%2e//x"]) {
    assert.equal(safeNextPath(safeNextPath(raw)), safeNextPath(raw), raw);
  }
});

test("flow: ログイン画面と更新のパス、画面に出す失敗の種類", () => {
  assert.equal(loginPath("/"), "/login");
  assert.equal(loginPath("/repos/x", "retry"), "/login?error=retry&next=%2Frepos%2Fx");
  assert.equal(refreshPath("/repos/x?a=1"), "/auth/refresh?next=%2Frepos%2Fx%3Fa%3D1");
  assert.equal(isLoginError("denied"), true);
  assert.equal(isLoginError("<script>"), false);
  assert.equal(isLoginError(null), false);
});

// --- GoTrue の応答 ---
test("session: GitHub の情報は identity_data から読む（本人が書き換えられる user_metadata は使わない）", () => {
  const user = parseAuthUser(userJson());
  assert.deepEqual(user, {
    id: USER_ID,
    github: { githubId: 583231, login: "octocat", name: "The Octocat", avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4" },
  });
});

test("session: GitHub の identity がない・形が違えば github は null（断る側）。id が UUID でなければ全体が null", () => {
  const emailOnly = { identity_id: "x", id: USER_ID, provider: "email", identity_data: { sub: USER_ID } };
  assert.equal(parseAuthUser(userJson([emailOnly]))?.github, null);
  assert.equal(parseAuthUser(userJson([]))?.github, null);
  assert.equal(parseAuthUser({ ...userJson(), identities: undefined })?.github, null);
  assert.equal(parseAuthUser(userJson([githubIdentity({ sub: "999" })]))?.github, null); // id と sub の食い違い
  assert.equal(parseAuthUser(userJson([{ ...githubIdentity(), id: "12ab" }]))?.github, null);
  assert.equal(parseAuthUser(userJson([githubIdentity({ user_name: "-bad;name", preferred_username: "-bad;name" })]))?.github, null);
  assert.equal(parseAuthUser({ ...userJson(), id: "not-a-uuid" }), null);
  assert.equal(parseAuthUser("x"), null);
});

test("session: ほかのホストのアイコン・空や制御文字の名前は null にする（登録は止めない）", () => {
  const github = parseAuthUser(userJson([githubIdentity({ avatar_url: "https://evil.example/a.png", name: " ", full_name: "a\u0000b" })]))?.github;
  assert.equal(github?.avatarUrl, null);
  assert.equal(github?.name, null);
  assert.equal(github?.login, "octocat");
  const fromFullName = parseAuthUser(userJson([githubIdentity({ name: undefined, full_name: "Mona" })]))?.github;
  assert.equal(fromFullName?.name, "Mona");
});

test("session: トークンの応答。Cookie に入れられない値・期限の形の違いは null", () => {
  const ok = parseSession(sessionJson());
  assert.equal(ok?.refreshToken, REFRESH_TOKEN_1);
  assert.equal(ok?.expiresIn, HOUR_S);
  assert.equal(parseSession(sessionJson({ access_token: "a.b" })), null);
  assert.equal(parseSession(sessionJson({ access_token: `${"a".repeat(4000)}.b.c` })), null);
  assert.equal(parseSession(sessionJson({ refresh_token: `${REFRESH_TOKEN_1};x=y` })), null); // Cookie のヘッダーを壊す文字
  assert.equal(parseSession(sessionJson({ expires_in: 0 })), null);
  assert.equal(parseSession(sessionJson({ expires_in: "3600" })), null);
  assert.equal(parseSession(sessionJson({ user: { id: "x" } })), null);
});

test("session: JWT の exp（署名は見ない）と、次にすることの判断", () => {
  const fresh = fakeJwt(NOW_S + HOUR_S);
  assert.equal(jwtExpiresAt(fresh), NOW_S + HOUR_S);
  assert.equal(jwtExpiresAt("a.b.c"), null);
  assert.equal(jwtExpiresAt("nope"), null);
  const soon = fakeJwt(NOW_S + REFRESH_MARGIN_MS / 1000 - 1);
  assert.deepEqual(nextSessionStep({ access: fresh, refresh: REFRESH_TOKEN_1 }, NOW_MS), { kind: "verify", accessToken: fresh });
  assert.deepEqual(nextSessionStep({ access: soon, refresh: REFRESH_TOKEN_1 }, NOW_MS), { kind: "refresh", refreshToken: REFRESH_TOKEN_1 });
  assert.deepEqual(nextSessionStep({ refresh: REFRESH_TOKEN_1 }, NOW_MS), { kind: "refresh", refreshToken: REFRESH_TOKEN_1 });
  assert.deepEqual(nextSessionStep({ access: soon }, NOW_MS), { kind: "login" });
  assert.deepEqual(nextSessionStep({}, NOW_MS), { kind: "login" });
});

test("session: Cookie の値は形を確かめてから使う（形の違う値は無いものとする）", () => {
  const fresh = fakeJwt(NOW_S + HOUR_S);
  assert.deepEqual(cookieTokens(fresh, REFRESH_TOKEN_1), { access: fresh, refresh: REFRESH_TOKEN_1 });
  assert.deepEqual(cookieTokens("garbage", "a;b"), { access: undefined, refresh: undefined });
});
