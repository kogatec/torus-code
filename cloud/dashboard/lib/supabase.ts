// Supabase（PostgREST）への出入り。外への呼び出しにはすべてタイムアウトを付ける。
// supabase-js には依存せず、fetch だけで書く（未検証。実際の Supabase に対しては試していない）。
import type { AllowRow, EventRow, RepositoryRow } from "./event-row.ts";
import type { SubscriptionChange } from "./stripe-plan.ts";
import {
  StoreError,
  type ApiKeyRecord,
  type BillingStore,
  type IngestStore,
  type OrgRecord,
  type ProfileRecord,
  type ProfileStore,
} from "./store.ts";

export const REQUEST_TIMEOUT_MS = 5000;

export interface SupabaseConfig {
  url: string;
  serviceRoleKey: string;
  anonKey: string;
}

type Fetch = typeof fetch;

async function call(doFetch: Fetch, url: string, init: RequestInit): Promise<unknown> {
  // 接続・タイムアウト・状態コード・本文の読み取り・JSON の解析のどれが失敗しても、cause つきの StoreError にする
  try {
    const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Supabase returned status ${res.status}`);
    const text = await res.text();
    return text === "" ? null : JSON.parse(text);
  } catch (err) {
    throw new StoreError("Supabase request failed", { cause: err });
  }
}

function rows(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
}

/** サービスロールで読み書きする実装（RLS をバイパスするので、呼び出し側が認証・認可を済ませてから使う） */
export class SupabaseStore implements IngestStore, BillingStore, ProfileStore {
  private readonly config: SupabaseConfig;
  private readonly doFetch: Fetch;

  constructor(config: SupabaseConfig, doFetch: Fetch = fetch) {
    this.config = config;
    this.doFetch = doFetch;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const key = this.config.serviceRoleKey;
    return { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...extra };
  }

  private get(path: string): Promise<unknown> {
    return call(this.doFetch, `${this.config.url}/rest/v1/${path}`, { method: "GET", headers: this.headers() });
  }

  private post(path: string, body: unknown, extra: Record<string, string> = {}): Promise<unknown> {
    return call(this.doFetch, `${this.config.url}/rest/v1/${path}`, {
      method: "POST",
      headers: this.headers(extra),
      body: JSON.stringify(body),
    });
  }

  async findKeyByPrefix(prefix: string): Promise<ApiKeyRecord | null> {
    const found = rows(await this.get(`api_keys?select=key_hash,org_id,revoked_at&prefix=eq.${encodeURIComponent(prefix)}&limit=1`))[0];
    if (!found) return null;
    return { keyHash: String(found.key_hash), orgId: String(found.org_id), revokedAt: (found.revoked_at as string | null) ?? null };
  }

  async getOrg(orgId: string): Promise<OrgRecord | null> {
    const found = rows(await this.get(`organizations?select=id,plan&id=eq.${encodeURIComponent(orgId)}&limit=1`))[0];
    if (!found) return null;
    return { id: String(found.id), plan: found.plan === "team" ? "team" : "oss" };
  }

  async ingest(repo: RepositoryRow, event: EventRow, allows: AllowRow[]): Promise<boolean> {
    return (await this.post("rpc/ingest_event", { p_repo: repo, p_row: event, p_allows: allows })) === true;
  }

  async applyStripeEvent(eventId: string, eventType: string, created: number, change: SubscriptionChange | null): Promise<boolean> {
    const body = { p_event_id: eventId, p_type: eventType, p_created: created, p_change: change };
    return (await this.post("rpc/apply_stripe_event", body)) === true;
  }

  async upsertProfile(profile: ProfileRecord): Promise<boolean> {
    const body = {
      p_profile: {
        id: profile.userId,
        github_id: profile.githubId,
        github_login: profile.githubLogin,
        display_name: profile.displayName,
        avatar_url: profile.avatarUrl,
      },
    };
    return (await this.post("rpc/upsert_profile", body)) === true;
  }
}

/** 利用者の JWT で、そのリポジトリでの自分の役割を聞く（repository_role。メンバーでなければ・リポジトリがなければ null） */
export async function repositoryRoleAsUser(config: SupabaseConfig, jwt: string, repoId: string, doFetch: Fetch = fetch): Promise<string | null> {
  const result = await call(doFetch, `${config.url}/rest/v1/rpc/repository_role`, {
    method: "POST",
    headers: { apikey: config.anonKey, Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_repo: repoId }),
  });
  return typeof result === "string" ? result : null;
}

/** 利用者の JWT で読む（RLS が効く。自分の組織の行だけ返る）。パスは呼び出し側が固定の形で組む */
export async function queryAsUser(config: SupabaseConfig, jwt: string, path: string, doFetch: Fetch = fetch): Promise<Record<string, unknown>[]> {
  const result = await call(doFetch, `${config.url}/rest/v1/${path}`, {
    method: "GET",
    headers: { apikey: config.anonKey, Authorization: `Bearer ${jwt}` },
  });
  return rows(result);
}
