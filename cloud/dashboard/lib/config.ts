// 設定（環境変数）の検証。起動時（モジュールの読み込み時）に1度だけ行い、欠けていれば problems に理由を入れる。
// 値そのものは problems に入れない（名前だけ）。
import type { SupabaseConfig } from "./supabase.ts";

type Env = Record<string, string | undefined>;
export interface Checked<T> {
  config: T | null;
  problems: string[];
}
export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  teamPriceIds: ReadonlySet<string>;
}

const PRICE_ID = /^price_[A-Za-z0-9]{6,}$/;
const PLACEHOLDER_PRICE_IDS = new Set(["price_xxx", "price_XXX"]);

/** ログイン（Supabase Auth の GitHub）に使う設定 */
export interface AuthConfig {
  /** SUPABASE_URL は origin の形にそろえてある（末尾の / なし） */
  supabase: SupabaseConfig;
  /** ダッシュボードの公開 URL の origin（例：https://cloud.example.com）。ログインの戻り先と、POST の送り元の確認に使う */
  appOrigin: string;
  /** APP_URL が https なら true（Cookie に Secure と __Host- を付ける）。http は localhost のときだけ許し、そのときは false */
  secureCookies: boolean;
}

const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ORIGIN_RULE = "must be an https origin without a path (http is allowed only for localhost)";

type OriginCheck = { ok: true; origin: string; secure: boolean } | { ok: false; missing: boolean };

/** origin だけの URL（パス・クエリ・資格情報なし）か。https と、localhost の http だけを通す（トークンを平文で送らない） */
function checkOrigin(raw: string | undefined): OriginCheck {
  if (!raw) return { ok: false, missing: true };
  if (!URL.canParse(raw)) return { ok: false, missing: false };
  const url = new URL(raw);
  const isLocalHttp = url.protocol === "http:" && LOCAL_HOSTNAMES.has(url.hostname);
  const isAllowedScheme = url.protocol === "https:" || isLocalHttp;
  const hasPathOrQuery = url.pathname !== "/" || url.search !== "" || url.hash !== "";
  const hasCredentials = url.username !== "" || url.password !== "";
  if (!isAllowedScheme || hasPathOrQuery || hasCredentials) return { ok: false, missing: false };
  return { ok: true, origin: url.origin, secure: url.protocol === "https:" };
}

/**
 * Supabase の3つ。SUPABASE_URL は https の origin（http は localhost だけ）に限り、末尾の / を落としてそろえる
 * （サービスロールの鍵と利用者のトークンを、平文や別のパスへ送らないため。すべての入口で同じ検証を通す）。
 */
export function checkSupabaseEnv(env: Env): Checked<SupabaseConfig> {
  const problems = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"].filter((k) => !env[k]).map((k) => `${k} is not set`);
  const url = checkOrigin(env.SUPABASE_URL);
  if (!url.ok && !url.missing) problems.push(`SUPABASE_URL ${ORIGIN_RULE}`);
  if (problems.length > 0 || !url.ok) return { config: null, problems };
  return {
    config: { url: url.origin, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY as string, anonKey: env.SUPABASE_ANON_KEY as string },
    problems,
  };
}

/** ログインに使う設定。Supabase の3つと APP_URL をまとめて確かめ、欠けや誤りをすべて problems に入れる（値は入れない） */
export function checkAuthEnv(env: Env): Checked<AuthConfig> {
  const supabase = checkSupabaseEnv(env);
  const app = checkOrigin(env.APP_URL);
  const problems = [...supabase.problems];
  if (!app.ok) problems.push(app.missing ? "APP_URL is not set" : `APP_URL ${ORIGIN_RULE}`);
  if (supabase.config === null || !app.ok) return { config: null, problems };
  return { config: { supabase: supabase.config, appOrigin: app.origin, secureCookies: app.secure }, problems };
}

export function checkStripeEnv(env: Env): Checked<StripeConfig> {
  const problems = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"].filter((k) => !env[k]).map((k) => `${k} is not set`);
  const ids = (env.STRIPE_TEAM_PRICE_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) problems.push("STRIPE_TEAM_PRICE_IDS is not set");
  for (const id of ids) {
    if (PLACEHOLDER_PRICE_IDS.has(id) || !PRICE_ID.test(id)) problems.push("STRIPE_TEAM_PRICE_IDS contains a placeholder or malformed price id");
  }
  if (problems.length > 0) return { config: null, problems: [...new Set(problems)] };
  return {
    config: { secretKey: env.STRIPE_SECRET_KEY as string, webhookSecret: env.STRIPE_WEBHOOK_SECRET as string, teamPriceIds: new Set(ids) },
    problems,
  };
}
