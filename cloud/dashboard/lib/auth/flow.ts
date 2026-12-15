// ログインの手続き（OAuth の state・PKCE・戻り先）の純粋な関数。
// state は redirect_to のクエリに入れ（GoTrue は redirect_to の既存のクエリを残して code を足す）、Cookie の値と比べる（CSRF 対策）。
// PKCE の verifier も Cookie に置くので、code は、ログインを始めたブラウザーでしかセッションに換えられない。
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AuthConfig } from "../config.ts";
import { isJsonObject, matchString, parseJsonOrUndefined } from "../json.ts";

export type RandomBytes = (size: number) => Uint8Array;

export interface LoginFlow {
  state: string;
  verifier: string;
  /** ログインの後に戻るパス（safeNextPath を通したもの） */
  next: string;
}

/** ログイン画面に出す失敗の種類。理由の細部は画面に出さない */
export const LOGIN_ERRORS = ["denied", "retry", "github_required", "unavailable"] as const;
export type LoginError = (typeof LOGIN_ERRORS)[number];

/** state と verifier に使う乱数のバイト数。base64url で 43 文字になり、RFC 7636 の verifier の長さ（43〜128）に入る */
const RANDOM_BYTES = 32;
const RANDOM_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const RANDOM_TOKEN_LENGTH = 43;
/** ログインの手続きの Cookie の寿命。GoTrue の側の手続き（flow state）は既定で 300 秒で切れる */
export const FLOW_COOKIE_MAX_AGE_S = 600;
const FLOW_COOKIE_VERSION = 1;
const MAX_FLOW_COOKIE_LENGTH = 1024;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_NEXT_LENGTH = 512;
/** 戻り先を解釈するときだけに使う、存在しないオリジン */
// torus-allow MNT-CONFIG-008: 接続先ではなく、パスを URL として解釈するための土台。.invalid は RFC 2606 でどこにも解決されない
const NEXT_BASE = "http://next.invalid";
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** 新しいログインの手続き。state と verifier は暗号用の乱数で作る */
export function newLoginFlow(next: string, random: RandomBytes = randomBytes): LoginFlow {
  const token = (): string => Buffer.from(random(RANDOM_BYTES)).toString("base64url");
  return { state: token(), verifier: token(), next };
}

/** PKCE の S256（RFC 7636）：verifier の SHA-256 を base64url にしたもの */
export function codeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/** Supabase Auth の /authorize（GitHub へ送る）の URL。戻り先は APP_URL の /auth/callback?state=… */
export function authorizeUrl(config: AuthConfig, flow: LoginFlow): string {
  const redirectTo = new URL("/auth/callback", config.appOrigin);
  redirectTo.searchParams.set("state", flow.state);
  const url = new URL("/auth/v1/authorize", config.supabase.url);
  url.searchParams.set("provider", "github");
  url.searchParams.set("redirect_to", redirectTo.toString());
  url.searchParams.set("code_challenge", codeChallenge(flow.verifier));
  url.searchParams.set("code_challenge_method", "s256");
  return url.toString();
}

/** 手続きを Cookie の値にする（JSON を base64url に。Cookie に使えない文字を含まない） */
export function encodeFlowCookie(flow: LoginFlow): string {
  const json = JSON.stringify({ v: FLOW_COOKIE_VERSION, state: flow.state, verifier: flow.verifier, next: flow.next });
  return Buffer.from(json, "utf8").toString("base64url");
}

/** Cookie の値から手続きを読む。外から書き換えられる値なので、形が1つでも違えば null */
export function decodeFlowCookie(value: string | undefined): LoginFlow | null {
  if (value === undefined || value.length > MAX_FLOW_COOKIE_LENGTH || !BASE64URL.test(value)) return null;
  const parsed = parseJsonOrUndefined(Buffer.from(value, "base64url").toString("utf8"));
  if (!isJsonObject(parsed) || parsed.v !== FLOW_COOKIE_VERSION) return null;
  const state = matchString(parsed.state, RANDOM_TOKEN, RANDOM_TOKEN_LENGTH);
  const verifier = matchString(parsed.verifier, RANDOM_TOKEN, RANDOM_TOKEN_LENGTH);
  const next = typeof parsed.next === "string" && safeNextPath(parsed.next) === parsed.next ? parsed.next : null;
  if (state === null || verifier === null || next === null) return null;
  return { state, verifier, next };
}

/** クエリの state。形（43 文字の base64url）が違えば null */
export function readState(raw: string | null): string | null {
  return matchString(raw, RANDOM_TOKEN, RANDOM_TOKEN_LENGTH);
}

/** 戻ってきた state が、Cookie に置いた state と同じか（定数時間で比べる） */
export function stateMatches(expected: string, actual: string | null): boolean {
  if (actual === null) return false;
  const expectedBytes = Buffer.from(expected, "utf8");
  const actualBytes = Buffer.from(actual, "utf8");
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

/**
 * ログインの後に戻る先。同じオリジンのパス（とクエリ）だけを通し、ほかは "/"。
 * "//evil.example" や "/\evil.example"（ブラウザーが別のホストと読む）、制御文字、ログインの画面と手続き（/login・/auth/）は通さない。
 */
export function safeNextPath(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw.length > MAX_NEXT_LENGTH) return "/";
  const isRootRelative = raw.startsWith("/") && !raw.startsWith("//");
  const hasUnsafeChars = raw.includes("\\") || CONTROL_CHARS.test(raw);
  if (!isRootRelative || hasUnsafeChars || !URL.canParse(raw, NEXT_BASE)) return "/";
  const url = new URL(raw, NEXT_BASE);
  // 正規化で . や .. の区間が消えると、"/.//evil.example" が "//evil.example"（ほかのホスト）になるので、結果をもう一度見る
  if (url.origin !== NEXT_BASE || url.pathname.startsWith("//") || isLoginPath(url.pathname)) return "/";
  return url.pathname + url.search;
}

function isLoginPath(pathname: string): boolean {
  return pathname === "/login" || pathname === "/auth" || pathname.startsWith("/auth/");
}

/** 画面に出してよい失敗の種類か（クエリの値をそのまま信じない） */
export function isLoginError(value: string | null): value is LoginError {
  return value !== null && (LOGIN_ERRORS as readonly string[]).includes(value);
}

/** ログイン画面のパス。失敗の種類と、戻り先（"/" 以外）をクエリに入れる */
export function loginPath(next: string, error: LoginError | null = null): string {
  const params = new URLSearchParams();
  if (error !== null) params.set("error", error);
  if (next !== "/") params.set("next", next);
  const query = params.toString();
  return query === "" ? "/login" : `/login?${query}`;
}

/** セッションの更新（/auth/refresh）のパス。更新の後に next へ戻る */
export function refreshPath(next: string): string {
  return `/auth/refresh?${new URLSearchParams({ next }).toString()}`;
}
