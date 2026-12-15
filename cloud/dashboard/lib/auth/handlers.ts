// ログイン（登録も同じ）・コールバック・セッションの更新・ログアウトの業務ロジック（HTTP の枠に依存しない）。
// route handler はこれを呼んで結果を返すだけ。code・state・verifier・トークンはログに出さない。
// どこで失敗しても、セッションの Cookie は付けずにログイン画面へ戻す（既定は拒否）。
import type { AuthConfig } from "../config.ts";
import { matchString } from "../json.ts";
import { describeError, newContext, type RequestContext } from "../log.ts";
import { StoreError, type ProfileStore } from "../store.ts";
import { cookieNames, expiredCookie, serializeCookie } from "./cookies.ts";
import {
  authorizeUrl,
  decodeFlowCookie,
  encodeFlowCookie,
  FLOW_COOKIE_MAX_AGE_S,
  loginPath,
  newLoginFlow,
  readState,
  safeNextPath,
  stateMatches,
  type LoginError,
  type RandomBytes,
} from "./flow.ts";
import {
  AuthRejectedError,
  cookieTokens,
  nextSessionStep,
  type AuthApi,
  type AuthSession,
  type CookieTokens,
  type SessionStep,
} from "./session.ts";

export type AuthResponse =
  | { kind: "redirect"; location: string; cookies: string[] }
  | { kind: "error"; status: number; error: string; requestId: string };

export interface AuthDeps {
  config: AuthConfig;
  auth: AuthApi;
  profiles: ProfileStore;
  /** 試験で差し替える。既定は暗号用乱数（crypto.randomBytes） */
  random?: RandomBytes;
  /** 今の時刻（ミリ秒）。試験で差し替える。既定は Date.now */
  now?: () => number;
}

/** コールバックのクエリを、形を確かめたもの（形の違う code・state は null） */
export interface CallbackParams {
  code: string | null;
  state: string | null;
  /** GoTrue が失敗を知らせるときの error（例：GitHub で拒否された access_denied）。形が違えば "unknown" */
  error: string | null;
}

export interface LogoutRequest {
  /** Origin ヘッダー */
  origin: string | null;
  /** Sec-Fetch-Site ヘッダー（Origin がないときだけ見る） */
  fetchSite: string | null;
}

/** リフレッシュトークンの Cookie の寿命。実際に使える期間は Supabase のセッションの設定で決まる */
export const REFRESH_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;
/** GoTrue の auth code（今は UUID）。形が変わっても通るよう、Cookie と URL に安全な文字だけを見る */
const AUTH_CODE = /^[A-Za-z0-9._~-]{8,}$/;
const MAX_AUTH_CODE_LENGTH = 512;
const OAUTH_ERROR = /^[a-z_]{1,64}$/;
const LOGGED_OUT_PATH = "/login?logged_out=1";

type Outcome<T> = { ok: true; value: T } | { ok: false; error: LoginError };

/** GET /auth/github?next=：state と PKCE の verifier を Cookie に置き、Supabase Auth（→ GitHub）へ送る */
export function handleLoginStart(deps: AuthDeps, search: URLSearchParams): AuthResponse {
  const { config } = deps;
  const flow = newLoginFlow(safeNextPath(search.get("next")), deps.random);
  const name = cookieNames(config.secureCookies).flow;
  const cookie = serializeCookie({ name, value: encodeFlowCookie(flow), maxAgeSeconds: FLOW_COOKIE_MAX_AGE_S }, config.secureCookies);
  return { kind: "redirect", location: authorizeUrl(config, flow), cookies: [cookie] };
}

/**
 * GET /auth/callback：state を Cookie と比べ、code を verifier と一緒にセッションに換え、
 * GitHub の identity から profiles を作るか更新してから、セッションの Cookie を付けて戻り先へ送る。
 * 途中の Cookie（flow）は、成功しても失敗しても消す。
 */
export async function handleCallback(
  deps: AuthDeps,
  search: URLSearchParams,
  cookies: ReadonlyMap<string, string>,
  ctx: RequestContext = newContext(),
): Promise<AuthResponse> {
  const { config } = deps;
  const params = readCallbackParams(search);
  const names = cookieNames(config.secureCookies);
  const clearFlow = expiredCookie(names.flow, config.secureCookies);
  const flow = decodeFlowCookie(cookies.get(names.flow));
  const next = flow?.next ?? "/";
  const toLoginWith = (error: LoginError): AuthResponse => redirectTo(config, loginPath(next, error), [clearFlow]);

  if (params.error !== null) {
    ctx.log({ level: "warn", msg: "oauth provider returned an error", request_id: ctx.requestId, error: params.error });
    return toLoginWith(params.error === "access_denied" ? "denied" : "retry");
  }
  if (flow === null || !stateMatches(flow.state, params.state)) {
    ctx.log({ level: "warn", msg: flow === null ? "login flow cookie missing" : "oauth state mismatch", request_id: ctx.requestId });
    return toLoginWith("retry");
  }
  if (params.code === null) return toLoginWith("retry");

  const session = await exchangeCode(deps.auth, params.code, flow.verifier, ctx);
  if (!session.ok) return toLoginWith(session.error);
  const usable = await ensureUsable(deps, session.value, ctx);
  if (!usable.ok) return toLoginWith(usable.error);
  const registered = await register(deps, session.value, ctx);
  if (!registered.ok) return toLoginWith(registered.error);
  return redirectTo(config, next, [clearFlow, ...sessionCookies(config, session.value)]);
}

/** GET /auth/refresh?next=：リフレッシュトークンで新しいセッションにして戻る。断られたら Cookie を消してログインへ */
export async function handleRefresh(
  deps: AuthDeps,
  search: URLSearchParams,
  cookies: ReadonlyMap<string, string>,
  ctx: RequestContext = newContext(),
): Promise<AuthResponse> {
  const { config } = deps;
  const next = safeNextPath(search.get("next"));
  const tokens = readTokens(config, cookies);
  if (tokens.refresh === undefined) return redirectTo(config, loginPath(next), clearedSessionCookies(config));

  let session: AuthSession;
  try {
    session = await deps.auth.refreshSession(tokens.refresh);
  } catch (err) {
    // 届かないときは Cookie を残す（あとで更新できる）。断られたら消して、ログインからやり直させる
    if (failureKind(err, "session refresh failed", ctx) === "unavailable") return redirectTo(config, loginPath(next, "unavailable"), []);
    return redirectTo(config, loginPath(next), clearedSessionCookies(config));
  }
  if (session.user.github === null) {
    await signOutQuietly(deps.auth, session.accessToken, ctx);
    return redirectTo(config, loginPath(next, "github_required"), clearedSessionCookies(config));
  }
  const usable = await ensureUsable(deps, session, ctx);
  if (!usable.ok) return redirectTo(config, loginPath(next, usable.error), clearedSessionCookies(config));
  return redirectTo(config, next, sessionCookies(config, session));
}

/** POST /auth/logout：同じオリジンからの POST だけ受ける。Supabase 側のこのセッションを終え（失敗しても）、Cookie を消してログイン画面へ */
export async function handleLogout(
  deps: AuthDeps,
  request: LogoutRequest,
  cookies: ReadonlyMap<string, string>,
  ctx: RequestContext = newContext(),
): Promise<AuthResponse> {
  const { config } = deps;
  if (!isSameOrigin(request, config.appOrigin)) {
    ctx.log({ level: "warn", msg: "cross-origin logout rejected", request_id: ctx.requestId });
    return { kind: "error", status: 403, error: "forbidden", requestId: ctx.requestId };
  }
  const accessToken = await accessTokenForLogout(deps.auth, nextSessionStep(readTokens(config, cookies), nowOf(deps)), ctx);
  if (accessToken !== null) await signOutQuietly(deps.auth, accessToken, ctx);
  return redirectTo(config, LOGGED_OUT_PATH, clearedSessionCookies(config));
}

/** 送り元が同じオリジンか。Origin があればそれで、なければ Sec-Fetch-Site で決める。どちらもなければ断る */
export function isSameOrigin(request: LogoutRequest, appOrigin: string): boolean {
  if (request.origin !== null) return request.origin === appOrigin;
  return request.fetchSite === "same-origin";
}

async function exchangeCode(auth: AuthApi, code: string, verifier: string, ctx: RequestContext): Promise<Outcome<AuthSession>> {
  try {
    return { ok: true, value: await auth.exchangeCode(code, verifier) };
  } catch (err) {
    return { ok: false, error: failureKind(err, "code exchange failed", ctx) === "unavailable" ? "unavailable" : "retry" };
  }
}

/**
 * 発行されたアクセストークンが、画面で「確かめる」側に入るか（残りが REFRESH_MARGIN_MS より長いか）。
 * JWT の期限がそれより短い設定や、こちらの時計が進んでいると、画面 → 更新 → 画面の行き来が止まらなくなるので、
 * そのセッションは捨てて止める（unavailable）。
 */
async function ensureUsable(deps: AuthDeps, session: AuthSession, ctx: RequestContext): Promise<Outcome<true>> {
  if (nextSessionStep({ access: session.accessToken }, nowOf(deps)).kind === "verify") return { ok: true, value: true };
  ctx.log({ level: "error", msg: "issued access token expires too soon (check the JWT expiry and the clock)", request_id: ctx.requestId });
  await signOutQuietly(deps.auth, session.accessToken, ctx);
  return { ok: false, error: "unavailable" };
}

/** GitHub の identity がなければ断り、あれば profiles に入れる。入れられなければ、作ったばかりのセッションを捨てる */
async function register(deps: AuthDeps, session: AuthSession, ctx: RequestContext): Promise<Outcome<true>> {
  const { user } = session;
  if (user.github === null) {
    ctx.log({ level: "warn", msg: "sign-in without a GitHub identity", request_id: ctx.requestId, user_id: user.id });
    await signOutQuietly(deps.auth, session.accessToken, ctx);
    return { ok: false, error: "github_required" };
  }
  const { github } = user;
  try {
    const created = await deps.profiles.upsertProfile({
      userId: user.id,
      githubId: github.githubId,
      githubLogin: github.login,
      displayName: github.name,
      avatarUrl: github.avatarUrl,
    });
    ctx.log({ level: "info", msg: created ? "user signed up" : "user signed in", request_id: ctx.requestId, user_id: user.id });
    return { ok: true, value: true };
  } catch (err) {
    failureKind(err, "profile upsert failed", ctx);
    await signOutQuietly(deps.auth, session.accessToken, ctx);
    return { ok: false, error: "unavailable" };
  }
}

/** ログアウトに使えるアクセストークン。期限が近ければ更新して得る（そのセッションを Supabase 側で終えるため）。得られなければ null */
async function accessTokenForLogout(auth: AuthApi, step: SessionStep, ctx: RequestContext): Promise<string | null> {
  if (step.kind === "verify") return step.accessToken;
  if (step.kind === "login") return null;
  try {
    return (await auth.refreshSession(step.refreshToken)).accessToken;
  } catch (err) {
    failureKind(err, "session refresh for logout failed", ctx);
    return null;
  }
}

/** セッションを Supabase 側で終える。失敗しても記録して進む（セッションの Cookie は付けない・消すので、ログインにはならない） */
async function signOutQuietly(auth: AuthApi, accessToken: string, ctx: RequestContext): Promise<void> {
  try {
    await auth.signOut(accessToken);
  } catch (err) {
    failureKind(err, "sign-out failed", ctx);
  }
}

/** 断られた（rejected）か、届かなかった（unavailable）かを記録して返す。想定外のエラー（バグ）は投げ直す */
function failureKind(err: unknown, msg: string, ctx: RequestContext): "rejected" | "unavailable" {
  if (err instanceof AuthRejectedError) {
    ctx.log({ level: "warn", msg, request_id: ctx.requestId, err: describeError(err) });
    return "rejected";
  }
  if (err instanceof StoreError) {
    ctx.log({ level: "error", msg, request_id: ctx.requestId, err: describeError(err) });
    return "unavailable";
  }
  throw err;
}

function nowOf(deps: AuthDeps): number {
  return (deps.now ?? Date.now)();
}

function readTokens(config: AuthConfig, cookies: ReadonlyMap<string, string>): CookieTokens {
  const names = cookieNames(config.secureCookies);
  return cookieTokens(cookies.get(names.access), cookies.get(names.refresh));
}

function sessionCookies(config: AuthConfig, session: AuthSession): string[] {
  const names = cookieNames(config.secureCookies);
  return [
    serializeCookie({ name: names.access, value: session.accessToken, maxAgeSeconds: session.expiresIn }, config.secureCookies),
    serializeCookie({ name: names.refresh, value: session.refreshToken, maxAgeSeconds: REFRESH_COOKIE_MAX_AGE_S }, config.secureCookies),
  ];
}

function clearedSessionCookies(config: AuthConfig): string[] {
  const names = cookieNames(config.secureCookies);
  return [expiredCookie(names.access, config.secureCookies), expiredCookie(names.refresh, config.secureCookies)];
}

/**
 * APP_URL の上の絶対 URL へのリダイレクト。path は safeNextPath を通したものか、固定のパスだけ。
 * 戻り先の検証をすり抜ける形があっても、行き先が APP_URL の外になるなら "/" へ送る（二重の守り）。
 */
function redirectTo(config: AuthConfig, path: string, cookies: string[]): AuthResponse {
  const url = new URL(path, config.appOrigin);
  const location = url.origin === config.appOrigin ? url.toString() : new URL("/", config.appOrigin).toString();
  return { kind: "redirect", location, cookies };
}

/** コールバックのクエリを入口で確かめる。外から来る値なので、形の違うものはそのまま使わない */
export function readCallbackParams(search: URLSearchParams): CallbackParams {
  const error = search.get("error");
  return {
    code: matchString(search.get("code"), AUTH_CODE, MAX_AUTH_CODE_LENGTH),
    state: readState(search.get("state")),
    // ログにも出すので、決まった形のものだけをそのまま使う
    error: error === null || OAUTH_ERROR.test(error) ? error : "unknown",
  };
}
