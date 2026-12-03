// Stripe のイベント → プランの変換（純粋な関数）。Stripe の SDK には依存しない。

export type Plan = "oss" | "team";

export interface SubscriptionChange {
  kind: "subscription";
  subscriptionId: string;
  customerId: string;
  status: string;
  priceId: string | null;
  plan: Plan;
  currentPeriodEnd: string | null;
}
export type StripeChange = SubscriptionChange | { kind: "ignore" };

const SUBSCRIPTION_EVENTS = new Set(["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"]);
/** 有効と見る status。past_due などは猶予を設けず oss に戻す（README に理由を書く） */
export const PAID_STATUSES: ReadonlySet<string> = new Set(["active", "trialing"]);

type Obj = Record<string, unknown>;
function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function itemsOf(sub: Obj): Obj[] {
  const items = isObj(sub.items) && Array.isArray(sub.items.data) ? sub.items.data : [];
  return items.filter(isObj);
}

function priceIdOf(item: Obj): string | null {
  return isObj(item.price) && typeof item.price.id === "string" ? item.price.id : null;
}

/** Stripe API 2025-03-31（basil）以降、current_period_end は items にある。すべての item のうち最も遅い日付。なければ購読本体の値 */
function periodEnd(sub: Obj, items: Obj[]): string | null {
  const seconds = items.map((i) => i.current_period_end).filter((v): v is number => typeof v === "number");
  if (typeof sub.current_period_end === "number") seconds.push(sub.current_period_end);
  return seconds.length > 0 ? new Date(Math.max(...seconds) * 1000).toISOString() : null;
}

/** 有料の状態で、いずれかの価格が team の価格なら team。それ以外（解約・未払い・知らない価格）は oss */
export function planFor(status: string, priceIds: readonly string[], teamPriceIds: ReadonlySet<string>): Plan {
  if (!PAID_STATUSES.has(status)) return "oss";
  return priceIds.some((id) => teamPriceIds.has(id)) ? "team" : "oss";
}

/** 環境変数の値（カンマ区切り）を集合にする */
export function parseTeamPriceIds(csv: string | undefined): Set<string> {
  return new Set((csv ?? "").split(",").map((s) => s.trim()).filter(Boolean));
}

/** 署名を確かめたあとのイベントを、プランの変更に直す。関係のないイベントは ignore */
export function planChangeFromEvent(event: unknown, teamPriceIds: ReadonlySet<string>): StripeChange {
  if (!isObj(event) || typeof event.type !== "string" || !SUBSCRIPTION_EVENTS.has(event.type)) return { kind: "ignore" };
  const sub = isObj(event.data) ? event.data.object : null;
  if (!isObj(sub) || typeof sub.id !== "string" || typeof sub.customer !== "string" || typeof sub.status !== "string") {
    return { kind: "ignore" };
  }
  const items = itemsOf(sub);
  const priceIds = items.map(priceIdOf).filter((id): id is string => id !== null);
  // 削除のイベントは、状態が残っていても oss にする
  const status = event.type === "customer.subscription.deleted" ? "canceled" : sub.status;
  const plan = planFor(status, priceIds, teamPriceIds);
  const teamPrice = priceIds.find((id) => teamPriceIds.has(id));
  return {
    kind: "subscription",
    subscriptionId: sub.id,
    customerId: sub.customer,
    status,
    priceId: teamPrice ?? priceIds[0] ?? null,
    plan,
    currentPeriodEnd: periodEnd(sub, items),
  };
}
