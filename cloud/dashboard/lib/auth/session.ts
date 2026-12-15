// Supabase Auth（GoTrue）の応答の検証と、Cookie のトークンで次に何をするかの判断（純粋な関数）。
// GitHub の情報は identities[].identity_data から読む。user_metadata は利用者が自分で書き換えられるので使わない。
import { isJsonObject, matchString, parseJsonOrUndefined, type JsonObject } from "../json.ts";

export interface GitHubIdentity {
  /** GitHub の数値の ID（変わらない） */
  githubId: number;
  /** ログイン名（変えられる） */
  login: string;
  name: string | null;
  /** GitHub のアイコンの置き場（avatars.githubusercontent.com）のものだけ。ほかは null */
  avatarUrl: string | null;
}
export interface AuthUser {
  /** auth.users の id（UUID） */
  id: string;
  /** GitHub の identity がなければ null（GitHub 以外で作られた利用者。Torus では断る） */
  github: GitHubIdentity | null;
}
/** GitHub の identity を持つと確かめた利用者 */
export interface SignedInUser {
  id: string;
  github: GitHubIdentity;
}
export interface AuthSession {
  accessToken: string;
  refreshToken: string;
  /** アクセストークンの残りの秒数 */
  expiresIn: number;
  user: AuthUser;
}
/** Cookie から読んだトークン。形の違う値は無いものとして扱う */
export interface CookieTokens {
  access?: string;
  refresh?: string;
}
export type SessionStep = { kind: "verify"; accessToken: string } | { kind: "refresh"; refreshToken: string } | { kind: "login" };

/** GoTrue が 4xx で断った（code の使い回し・期限切れ・失効・署名の誤り・ログアウト済みなど）。理由は分けず、ログインからやり直させる */
export class AuthRejectedError extends Error {
  readonly code = "AUTH_REJECTED";
}

/**
 * Supabase Auth への出入り（本番は GoTrueClient。試験では偽物）。
 * 断られたら AuthRejectedError、届かない・形の違う応答は StoreError を投げる。
 */
export interface AuthApi {
  exchangeCode(authCode: string, codeVerifier: string): Promise<AuthSession>;
  refreshSession(refreshToken: string): Promise<AuthSession>;
  /** アクセストークンの持ち主。署名・期限に加えて、セッションが残っているか（ログアウト済みでないか）も GoTrue が確かめる */
  getUser(accessToken: string): Promise<AuthUser>;
  /** このセッションだけを終える（ほかの端末のセッションは残す） */
  signOut(accessToken: string): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_LENGTH = 36;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** Cookie に入れてそのまま使えるアクセストークンの長さの上限（Cookie 1つの上限から、名前と属性の分を引いた） */
export const MAX_ACCESS_TOKEN_LENGTH = 3600;
/** Cookie に入れてよい文字だけ（cookies.ts の COOKIE_VALUE と同じ文字の範囲） */
const REFRESH_TOKEN = /^[A-Za-z0-9._~+/=-]{8,}$/;
const MAX_REFRESH_TOKEN_LENGTH = 512;
const GITHUB_ID = /^[1-9][0-9]{0,15}$/;
const GITHUB_ID_LENGTH = 16;
/** 0002 の profiles.github_login の check と同じ */
const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const GITHUB_LOGIN_LENGTH = 100;
const AVATAR_URL = /^https:\/\/avatars\.githubusercontent\.com\/[A-Za-z0-9/?=&._%-]*$/;
const MAX_AVATAR_URL_LENGTH = 500;
const MAX_NAME_LENGTH = 255;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** GoTrue の既定は 3600 秒。それより長い設定でも1日までにする */
const MAX_EXPIRES_IN_S = 86_400;
/** アクセストークンの残りがこれより短ければ、確かめずに先に更新する */
export const REFRESH_MARGIN_MS = 60_000;
const MS_PER_SECOND = 1000;

/** GoTrue の利用者（/user の応答・セッションの user）。id が UUID でなければ null */
export function parseAuthUser(value: unknown): AuthUser | null {
  if (!isJsonObject(value)) return null;
  const id = matchString(value.id, UUID, UUID_LENGTH);
  if (id === null) return null;
  return { id, github: parseGitHubIdentity(value.identities) };
}

/** identities のうち GitHub のもの。形が違えば null（GitHub でログインしていないのと同じ扱いで、断る側に倒す） */
function parseGitHubIdentity(identities: unknown): GitHubIdentity | null {
  if (!Array.isArray(identities)) return null;
  const github: unknown = identities.find((identity) => isJsonObject(identity) && identity.provider === "github");
  if (!isJsonObject(github) || !isJsonObject(github.identity_data)) return null;
  const data = github.identity_data;
  // GoTrue は GitHub の ID を identity の id と identity_data.sub の両方に入れる。食い違えば信じない
  const githubId = matchString(github.id, GITHUB_ID, GITHUB_ID_LENGTH);
  if (githubId === null || data.sub !== githubId) return null;
  const login = matchString(data.user_name ?? data.preferred_username, GITHUB_LOGIN, GITHUB_LOGIN_LENGTH);
  if (login === null) return null;
  return {
    githubId: Number(githubId),
    login,
    name: displayNameOf(data),
    avatarUrl: matchString(data.avatar_url, AVATAR_URL, MAX_AVATAR_URL_LENGTH),
  };
}

/** 表示名。空・長すぎる・制御文字を含むものは null（DB の check と、画面に出すときの崩れを避ける） */
function displayNameOf(data: JsonObject): string | null {
  const raw = typeof data.name === "string" ? data.name : data.full_name;
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  const isUsable = name.length > 0 && name.length <= MAX_NAME_LENGTH && !CONTROL_CHARS.test(name);
  return isUsable ? name : null;
}

function isExpiresIn(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  return value > 0 && value <= MAX_EXPIRES_IN_S;
}

/** トークンの発行・更新の応答。Cookie にそのまま入れられない値（大きすぎる・使えない文字）なら null */
export function parseSession(value: unknown): AuthSession | null {
  if (!isJsonObject(value) || !isExpiresIn(value.expires_in)) return null;
  const accessToken = matchString(value.access_token, JWT, MAX_ACCESS_TOKEN_LENGTH);
  const refreshToken = matchString(value.refresh_token, REFRESH_TOKEN, MAX_REFRESH_TOKEN_LENGTH);
  const user = parseAuthUser(value.user);
  if (accessToken === null || refreshToken === null || user === null) return null;
  return { accessToken, refreshToken, expiresIn: value.expires_in, user };
}

/** Cookie の値を、形を確かめてからトークンとして扱う（外から書き換えられる値なので） */
export function cookieTokens(access: string | undefined, refresh: string | undefined): CookieTokens {
  return {
    access: matchString(access, JWT, MAX_ACCESS_TOKEN_LENGTH) ?? undefined,
    refresh: matchString(refresh, REFRESH_TOKEN, MAX_REFRESH_TOKEN_LENGTH) ?? undefined,
  };
}

/**
 * JWT の exp（秒）。署名は確かめない：先に更新するかどうかを決めるためだけに使う。
 * 本人かどうかは、毎回 GoTrue（getUser）と PostgREST（RLS）が署名を確かめて決める。読めなければ null。
 */
export function jwtExpiresAt(token: string): number | null {
  if (!JWT.test(token)) return null;
  const claims = parseJsonOrUndefined(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  if (!isJsonObject(claims) || typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return null;
  return claims.exp;
}

function isFresh(accessToken: string, nowMs: number): boolean {
  const expiresAt = jwtExpiresAt(accessToken);
  return expiresAt !== null && expiresAt * MS_PER_SECOND - nowMs > REFRESH_MARGIN_MS;
}

/** Cookie のトークンから、次にすること：確かめる（期限内）・更新する（期限が近いか切れた）・ログインからやり直す（どちらもない） */
export function nextSessionStep(tokens: CookieTokens, nowMs: number): SessionStep {
  if (tokens.access !== undefined && isFresh(tokens.access, nowMs)) return { kind: "verify", accessToken: tokens.access };
  if (tokens.refresh !== undefined) return { kind: "refresh", refreshToken: tokens.refresh };
  return { kind: "login" };
}

/** GitHub の identity を持つ利用者だけを SignedInUser にする。持たなければ null（断る） */
export function asSignedInUser(user: AuthUser): SignedInUser | null {
  return user.github === null ? null : { id: user.id, github: user.github };
}
