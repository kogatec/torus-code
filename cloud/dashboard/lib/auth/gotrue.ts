// Supabase Auth（GoTrue）への出入り。supabase-js には依存せず fetch だけで書く。外への呼び出しにはすべてタイムアウトを付ける。
// 4xx は AuthRejectedError（その資格では通さない）、届かない・5xx・429・形の違う応答は StoreError（今は確かめられない）にする。
// 未検証：実際の Supabase に対しては試していない（エンドポイントと項目名は GoTrue のソースで確かめた）。
import { parseJsonOrUndefined } from "../json.ts";
import { StoreError } from "../store.ts";
import { REQUEST_TIMEOUT_MS, type SupabaseConfig } from "../supabase.ts";
import { AuthRejectedError, parseAuthUser, parseSession, type AuthApi, type AuthSession, type AuthUser } from "./session.ts";

type Fetch = typeof fetch;

/** GoTrue が資格を断るときの状態コード（400 検証・401 トークンなし・403 署名やセッション・404 code が見つからない・422 期限切れ） */
const REJECTED_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 422]);

/** GoTrue への1回の呼び出し（こちらから送るもの） */
interface AuthCall {
  method: "GET" | "POST";
  /** /auth/v1/ のあとのパス（固定の形だけ。外からの値は入れない） */
  path: string;
  accessToken?: string;
  body?: Record<string, string>;
}

/** AuthApi の本番の実装。設定（SUPABASE_URL・SUPABASE_ANON_KEY）は起動時に検証済みのものを受け取る */
export class GoTrueClient implements AuthApi {
  private readonly config: SupabaseConfig;
  private readonly doFetch: Fetch;

  constructor(config: SupabaseConfig, doFetch: Fetch = fetch) {
    this.config = config;
    this.doFetch = doFetch;
  }

  /** PKCE：コールバックの code を、Cookie の verifier と一緒にセッションに換える（code は1回しか使えない） */
  async exchangeCode(authCode: string, codeVerifier: string): Promise<AuthSession> {
    const body = await this.request({ method: "POST", path: "token?grant_type=pkce", body: { auth_code: authCode, code_verifier: codeVerifier } });
    return sessionOf(body);
  }

  /** リフレッシュトークンで新しいセッションにする（古いリフレッシュトークンは使えなくなる） */
  async refreshSession(refreshToken: string): Promise<AuthSession> {
    const body = await this.request({ method: "POST", path: "token?grant_type=refresh_token", body: { refresh_token: refreshToken } });
    return sessionOf(body);
  }

  async getUser(accessToken: string): Promise<AuthUser> {
    const user = parseAuthUser(await this.request({ method: "GET", path: "user", accessToken }));
    if (user === null) throw new StoreError("Supabase Auth returned an unexpected user");
    return user;
  }

  async signOut(accessToken: string): Promise<void> {
    await this.request({ method: "POST", path: "logout?scope=local", accessToken });
  }

  private async request(call: AuthCall): Promise<unknown> {
    const headers: Record<string, string> = { apikey: this.config.anonKey };
    if (call.accessToken !== undefined) headers.Authorization = `Bearer ${call.accessToken}`;
    if (call.body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    let text: string;
    try {
      res = await this.doFetch(`${this.config.url}/auth/v1/${call.path}`, {
        method: call.method,
        headers,
        body: call.body === undefined ? undefined : JSON.stringify(call.body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        // リダイレクトには従わない（トークンを別の宛先へ運ばない）
        redirect: "error",
      });
      // 応答は小さいので読み切る（断られたときも、接続を使い回せるように）
      text = await res.text();
    } catch (err) {
      throw new StoreError("Supabase Auth request failed", { cause: err });
    }
    if (REJECTED_STATUSES.has(res.status)) throw new AuthRejectedError(`Supabase Auth rejected the request (status ${res.status})`);
    if (!res.ok) throw new StoreError("Supabase Auth request failed", { cause: new Error(`Supabase Auth returned status ${res.status}`) });
    return parseBody(text);
  }
}

function parseBody(text: string): unknown {
  if (text === "") return null;
  const value = parseJsonOrUndefined(text);
  // JSON の解析エラーのメッセージには本文の一部が入る（トークンを含みうる）ので、cause には付けない（ログに出さない）
  if (value === undefined) throw new StoreError("Supabase Auth returned invalid JSON");
  return value;
}

function sessionOf(body: unknown): AuthSession {
  const session = parseSession(body);
  if (session === null) throw new StoreError("Supabase Auth returned an unexpected session");
  return session;
}
