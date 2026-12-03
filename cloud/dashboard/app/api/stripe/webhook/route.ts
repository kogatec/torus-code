// 未検証。署名の確認には「生の本文」が要るので、req.text() で読む（json() で読むと署名が合わなくなる）。
import Stripe from "stripe";
import { checkStripeEnv, checkSupabaseEnv } from "@/lib/config.ts";
import { handleStripeWebhook } from "@/lib/handlers.ts";
import { notConfigured, toResponse } from "@/lib/http.ts";
import { SupabaseStore } from "@/lib/supabase.ts";

export const runtime = "nodejs";

const STRIPE_TIMEOUT_MS = 5000;

// 起動時に1度だけ検証する。欠けていれば（価格 ID が空や price_xxx のままでも）500 を返し、Stripe に再送させる
const stripeEnv = checkStripeEnv(process.env);
const supabase = checkSupabaseEnv(process.env);

export async function POST(req: Request): Promise<Response> {
  const stripeConfig = stripeEnv.config;
  const supabaseConfig = supabase.config;
  if (stripeConfig === null || supabaseConfig === null) return notConfigured([...stripeEnv.problems, ...supabase.problems]);

  const stripe = new Stripe(stripeConfig.secretKey, { timeout: STRIPE_TIMEOUT_MS, maxNetworkRetries: 1 });
  const result = await handleStripeWebhook(
    {
      store: new SupabaseStore(supabaseConfig),
      teamPriceIds: stripeConfig.teamPriceIds,
      verify: (rawBody, signature) => stripe.webhooks.constructEvent(rawBody, signature, stripeConfig.webhookSecret),
    },
    await req.text(),
    req.headers.get("stripe-signature"),
  );
  return toResponse(result);
}
