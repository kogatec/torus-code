// ログインの試験で共有する偽物と値（*.test.ts ではないので、これ自体は実行されない）。値はすべて試験用の作りもの。
// トークンは試験ごとに作る使い捨て（判定は、この値と同じかどうかだけを見るので、乱数の中身には左右されない）。
import { randomBytes } from "node:crypto";
import type { AuthConfig } from "../lib/config.ts";
import type { AuthDeps } from "../lib/auth/handlers.ts";
import type { RandomBytes } from "../lib/auth/flow.ts";
import { parseAuthUser, parseSession, type AuthApi, type AuthSession, type AuthUser } from "../lib/auth/session.ts";
import type { LogEntry, RequestContext } from "../lib/log.ts";
import type { ProfileRecord, ProfileStore } from "../lib/store.ts";
import { StoreError } from "../lib/store.ts";

export const USER_ID = "11111111-1111-4111-8111-111111111111";
export const GITHUB_ID = "583231";
/** 試験の「今」（2026-12-01T00:00:00Z）。時刻に頼らないよう、すべての試験でこれを使う */
export const NOW_MS = Date.UTC(2026, 11, 1);
const MS_PER_SECOND = 1000;
export const NOW_S = NOW_MS / MS_PER_SECOND;
export const HOUR_S = 3600;
/** リフレッシュトークン（1回目の発行・更新後） */
export const REFRESH_TOKEN_1 = randomBytes(16).toString("base64url");
export const REFRESH_TOKEN_2 = randomBytes(16).toString("base64url");

export const CONFIG: AuthConfig = {
  supabase: { url: "https://proj.supabase.co", anonKey: "anon-key-for-tests", serviceRoleKey: "service-key-for-tests" },
  appOrigin: "https://cloud.example.com",
  secureCookies: true,
};

/** HS256 の署名を base64url にしたときの長さ（飾りの署名に使う） */
const SIGNATURE_LENGTH = 43;
const BYTE_VALUES = 256;

/** 署名の部分は飾り（GoTrue が確かめる前提なので、こちらでは exp を読むだけ） */
export function fakeJwt(expS: number, sub: string = USER_ID): string {
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub, exp: expS, role: "authenticated" })}.${"s".repeat(SIGNATURE_LENGTH)}`;
}

/** GoTrue が返す GitHub の identity（キーは GoTrue の provider.Claims の structs タグのとおり） */
export function githubIdentity(dataOverrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    identity_id: "22222222-2222-4222-8222-222222222222",
    id: GITHUB_ID,
    user_id: USER_ID,
    provider: "github",
    identity_data: {
      iss: "https://api.github.com",
      sub: GITHUB_ID,
      provider_id: GITHUB_ID,
      name: "The Octocat",
      full_name: "The Octocat",
      preferred_username: "octocat",
      user_name: "octocat",
      avatar_url: "https://avatars.githubusercontent.com/u/583231?v=4",
      email: "octocat@example.com",
      email_verified: true,
      ...dataOverrides,
    },
  };
}

/** GoTrue の利用者の JSON。user_metadata には、本人が書き換えた想定の別の名前を入れておく（使われないことを確かめる） */
export function userJson(identities: unknown[] = [githubIdentity()]): Record<string, unknown> {
  return {
    id: USER_ID,
    aud: "authenticated",
    role: "authenticated",
    app_metadata: { provider: "github", providers: ["github"] },
    user_metadata: { user_name: "someone-else", avatar_url: "https://evil.example/a.png" },
    identities,
  };
}

/** /token の応答の JSON */
export function sessionJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    access_token: fakeJwt(NOW_S + HOUR_S),
    token_type: "bearer",
    expires_in: HOUR_S,
    expires_at: NOW_S + HOUR_S,
    refresh_token: REFRESH_TOKEN_1,
    user: userJson(),
    ...overrides,
  };
}

/** 検証を通したセッション */
export function session(overrides: Record<string, unknown> = {}): AuthSession {
  const parsed = parseSession(sessionJson(overrides));
  if (parsed === null) throw new Error("test fixture: invalid session");
  return parsed;
}

/** 検証を通した利用者 */
export function authUser(identities: unknown[] = [githubIdentity()]): AuthUser {
  const parsed = parseAuthUser(userJson(identities));
  if (parsed === null) throw new Error("test fixture: invalid user");
  return parsed;
}

type Result<T> = T | Error;

/** 呼ばれた順に記録する、Supabase Auth の偽物 */
export class FakeAuth implements AuthApi {
  calls: string[] = [];
  exchangeResult: Result<AuthSession> = session();
  refreshResult: Result<AuthSession> = session({ access_token: fakeJwt(NOW_S + 2 * HOUR_S), refresh_token: REFRESH_TOKEN_2 });
  userResult: Result<AuthUser> = authUser();
  signOutError: Error | null = null;

  async exchangeCode(authCode: string, codeVerifier: string): Promise<AuthSession> {
    this.calls.push(`exchange:${authCode}:${codeVerifier}`);
    return settle(this.exchangeResult);
  }
  async refreshSession(refreshToken: string): Promise<AuthSession> {
    this.calls.push(`refresh:${refreshToken}`);
    return settle(this.refreshResult);
  }
  async getUser(accessToken: string): Promise<AuthUser> {
    this.calls.push(`user:${accessToken}`);
    return settle(this.userResult);
  }
  async signOut(accessToken: string): Promise<void> {
    this.calls.push(`signout:${accessToken}`);
    if (this.signOutError !== null) throw this.signOutError;
  }
}

function settle<T>(result: Result<T>): T {
  if (result instanceof Error) throw result;
  return result;
}

/** profiles の偽物。2回目からは「更新」（false）を返す */
export class FakeProfiles implements ProfileStore {
  upserts: ProfileRecord[] = [];
  known = new Set<string>();
  isDown = false;

  async upsertProfile(profile: ProfileRecord): Promise<boolean> {
    if (this.isDown) throw new StoreError("down");
    this.upserts.push(profile);
    const created = !this.known.has(profile.userId);
    this.known.add(profile.userId);
    return created;
  }
}

/** 0, 1, 2, … と並ぶバイト列を返す乱数の代わり（試験ごとに作る） */
export function sequenceRandom(): RandomBytes {
  let next = 0;
  return (size: number) => Uint8Array.from({ length: size }, () => next++ % BYTE_VALUES);
}

/** 偽物をつないだ依存（時刻は NOW_MS、乱数は sequenceRandom） */
export function makeDeps(overrides: Partial<AuthDeps> = {}): AuthDeps & { auth: FakeAuth; profiles: FakeProfiles } {
  return { config: CONFIG, auth: new FakeAuth(), profiles: new FakeProfiles(), random: sequenceRandom(), now: () => NOW_MS, ...overrides } as AuthDeps & {
    auth: FakeAuth;
    profiles: FakeProfiles;
  };
}

/** ログを集める文脈（request_id は固定） */
export function collect(logs: LogEntry[] = []): RequestContext {
  return { requestId: "req-1", log: (entry: LogEntry) => void logs.push(entry) };
}

/** Set-Cookie の値から「名前=値」の値だけ */
export function cookieValue(setCookie: string): string {
  const pair = setCookie.split(";")[0];
  return pair.slice(pair.indexOf("=") + 1);
}

/** Set-Cookie の一覧から、名前で探す */
export function findCookie(cookies: string[], name: string): string | undefined {
  return cookies.find((c) => c.startsWith(`${name}=`));
}
