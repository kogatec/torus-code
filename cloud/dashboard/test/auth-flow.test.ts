// ログインの流れを通しで確かめる（開始 → GoTrue の /authorize → コールバック → 画面 → 更新 → ログアウト）。
// GoTrue は、fetch を差し替えた代役（通信はしない）。代役は本物と同じく、/authorize で code_challenge を覚え、
// /token?grant_type=pkce で verifier の S256 を確かめ、redirect_to の既存のクエリを残して code を足す。
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { cookieNames, parseCookieHeader } from "../lib/auth/cookies.ts";
import { GoTrueClient } from "../lib/auth/gotrue.ts";
import { checkPageAccess } from "../lib/auth/guard.ts";
import { handleCallback, handleLoginStart, handleLogout, handleRefresh } from "../lib/auth/handlers.ts";
import { cookieTokens } from "../lib/auth/session.ts";
import { toAuthResponse } from "../lib/http.ts";
import { collect, CONFIG, fakeJwt, FakeProfiles, githubIdentity, NOW_MS, NOW_S, HOUR_S, sequenceRandom, USER_ID } from "./auth-fixtures.ts";

/** GoTrue の代役。セッションとリフレッシュトークンを覚え、ログアウトしたセッションのトークンは断る */
class FakeGoTrue {
  readonly seen: string[] = [];
  private readonly flows = new Map<string, string>(); // auth code → code_challenge
  private readonly sessions = new Set<string>();
  private readonly refreshTokens = new Map<string, string>(); // refresh token → session
  private readonly user = { id: USER_ID, user_metadata: { user_name: "tampered" }, identities: [githubIdentity()] };

  readonly doFetch = (async (input: string, init: RequestInit = {}) => this.handle(new URL(input), init)) as unknown as typeof fetch;

  private handle(url: URL, init: RequestInit): Response {
    this.seen.push(`${init.method ?? "GET"} ${url.pathname}${url.search}`);
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (headers.apikey !== CONFIG.supabase.anonKey) return Response.json({ msg: "no apikey" }, { status: 401 });
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, string>) : {};
    const route = `${url.pathname}?${url.searchParams.get("grant_type") ?? ""}`;
    if (route === "/auth/v1/token?pkce") return this.exchange(body);
    if (route === "/auth/v1/token?refresh_token") return this.refresh(body.refresh_token);
    const sessionId = this.sessionOf(headers.Authorization);
    if (sessionId === null) return Response.json({ error_code: "session_not_found" }, { status: 403 });
    if (url.pathname === "/auth/v1/user") return Response.json(this.user);
    this.sessions.delete(sessionId); // /auth/v1/logout?scope=local
    return new Response(null, { status: 204 });
  }

  /** ブラウザーが /authorize を開いたことにして（GitHub の同意も済ませて）、戻り先の URL を返す */
  authorize(location: string): URL {
    const url = new URL(location);
    const code = randomBytes(16).toString("hex");
    this.flows.set(code, url.searchParams.get("code_challenge") ?? "");
    const back = new URL(url.searchParams.get("redirect_to") ?? "");
    back.searchParams.set("code", code);
    return back;
  }

  private exchange(body: Record<string, string>): Response {
    const challenge = this.flows.get(body.auth_code);
    if (challenge === undefined) return Response.json({ error_code: "flow_state_not_found" }, { status: 404 });
    if (createHash("sha256").update(body.code_verifier).digest("base64url") !== challenge) {
      return Response.json({ error_code: "bad_code_verifier" }, { status: 400 });
    }
    this.flows.delete(body.auth_code);
    const sessionId = randomBytes(8).toString("hex");
    this.sessions.add(sessionId);
    return this.issue(sessionId);
  }

  private refresh(refreshToken: string): Response {
    const sessionId = this.refreshTokens.get(refreshToken);
    if (sessionId === undefined || !this.sessions.has(sessionId)) return Response.json({ error_code: "refresh_token_not_found" }, { status: 400 });
    this.refreshTokens.delete(refreshToken);
    return this.issue(sessionId);
  }

  private issue(sessionId: string): Response {
    const refreshToken = randomBytes(16).toString("base64url");
    this.refreshTokens.set(refreshToken, sessionId);
    // セッションの ID を JWT の sub の代わりに入れる（代役が、どのセッションのトークンかを知るため）
    return Response.json({ access_token: fakeJwt(NOW_S + HOUR_S, sessionId), expires_in: HOUR_S, refresh_token: refreshToken, user: this.user });
  }

  private sessionOf(authorization: string | undefined): string | null {
    const token = (authorization ?? "").replace(/^Bearer /, "");
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8") || "{}") as { sub?: string };
    return claims.sub !== undefined && this.sessions.has(claims.sub) ? claims.sub : null;
  }
}

/** ブラウザーの Cookie の入れ物（Set-Cookie を受け、Max-Age=0 で消す） */
class CookieJar {
  readonly values = new Map<string, string>();

  keep(res: Response): void {
    for (const cookie of res.headers.getSetCookie()) {
      const pair = cookie.split("; ")[0];
      const name = pair.slice(0, pair.indexOf("="));
      if (cookie.includes("Max-Age=0")) this.values.delete(name);
      else this.values.set(name, pair.slice(pair.indexOf("=") + 1));
    }
  }

  header(): Map<string, string> {
    return parseCookieHeader([...this.values].map(([name, value]) => `${name}=${value}`).join("; "));
  }
}

test("flow: 開始 → GitHub → コールバック → 画面 → 更新 → ログアウトまで、Cookie と state と PKCE がつながる", async () => {
  const gotrue = new FakeGoTrue();
  const profiles = new FakeProfiles();
  const deps = { config: CONFIG, auth: new GoTrueClient(CONFIG.supabase, gotrue.doFetch), profiles, random: sequenceRandom(), now: () => NOW_MS };
  const names = cookieNames(true);
  const browser = new CookieJar();

  const start = toAuthResponse(handleLoginStart(deps, new URLSearchParams({ next: "/repos/abc" })));
  browser.keep(start);
  const callbackUrl = gotrue.authorize(start.headers.get("location") ?? "");
  assert.equal(`${callbackUrl.origin}${callbackUrl.pathname}`, "https://cloud.example.com/auth/callback");

  // 同じ URL を、ログインを始めていない別のブラウザーで開いても、交換まで進まない
  const elsewhere = toAuthResponse(await handleCallback(deps, callbackUrl.searchParams, new Map(), collect()));
  assert.match(elsewhere.headers.get("location") ?? "", /\/login\?error=retry/);

  const callback = toAuthResponse(await handleCallback(deps, callbackUrl.searchParams, browser.header(), collect()));
  browser.keep(callback);
  assert.equal(callback.headers.get("location"), "https://cloud.example.com/repos/abc");
  assert.deepEqual([...browser.values.keys()].sort(), [names.access, names.refresh]);
  assert.equal(profiles.upserts[0].githubLogin, "octocat"); // user_metadata（"tampered"）ではなく identity から

  // 同じ code はもう使えない
  const replay = await handleCallback(deps, callbackUrl.searchParams, new Map([[names.flow, start.headers.getSetCookie()[0].split("; ")[0].split("=")[1]]]), collect());
  assert.match(replay.kind === "redirect" ? replay.location : "", /\/login\?error=retry/);

  const tokens = (): ReturnType<typeof cookieTokens> => cookieTokens(browser.values.get(names.access), browser.values.get(names.refresh));
  const page = await checkPageAccess(deps.auth, { tokens: tokens(), path: "/repos/abc", nowMs: NOW_MS }, collect());
  assert.equal(page.kind, "signed_in");

  const oldRefresh = browser.values.get(names.refresh) ?? "";
  browser.keep(toAuthResponse(await handleRefresh(deps, new URLSearchParams({ next: "/repos/abc" }), browser.header(), collect())));
  assert.notEqual(browser.values.get(names.refresh), oldRefresh);
  const reused = await handleRefresh(deps, new URLSearchParams(), new Map([[names.refresh, oldRefresh]]), collect());
  assert.equal(reused.kind === "redirect" ? reused.location : "", "https://cloud.example.com/login");

  const beforeLogout = tokens();
  const sameOrigin = { origin: CONFIG.appOrigin, fetchSite: "same-origin" };
  browser.keep(toAuthResponse(await handleLogout(deps, sameOrigin, browser.header(), collect())));
  assert.equal(browser.values.size, 0);
  // ログアウトの前のアクセストークンは、期限内でも通らない（画面は毎回 GoTrue に聞く）
  const after = await checkPageAccess(deps.auth, { tokens: beforeLogout, path: "/repos/abc", nowMs: NOW_MS }, collect());
  assert.deepEqual(after, { kind: "redirect", location: "/login?next=%2Frepos%2Fabc" });

  assert.deepEqual(gotrue.seen, [
    "POST /auth/v1/token?grant_type=pkce",
    "POST /auth/v1/token?grant_type=pkce",
    "GET /auth/v1/user",
    "POST /auth/v1/token?grant_type=refresh_token",
    "POST /auth/v1/token?grant_type=refresh_token",
    "POST /auth/v1/logout?scope=local",
    "GET /auth/v1/user",
  ]);
});
