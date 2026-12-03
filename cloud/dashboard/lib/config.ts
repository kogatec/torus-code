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

export function checkSupabaseEnv(env: Env): Checked<SupabaseConfig> {
  const problems = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"].filter((k) => !env[k]).map((k) => `${k} is not set`);
  if (problems.length > 0) return { config: null, problems };
  return {
    config: { url: env.SUPABASE_URL as string, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY as string, anonKey: env.SUPABASE_ANON_KEY as string },
    problems,
  };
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
