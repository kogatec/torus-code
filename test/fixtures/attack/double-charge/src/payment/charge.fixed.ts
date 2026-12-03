// 課金の処理（直した版）：冪等キーごとに、進行中の処理を1つにまとめる。
// 同じ key の並行の要求は、同じ結果を返すだけで、課金は1回になる。
export interface ChargeRequest {
  user: string;
  amount: number;
  key?: string;
}

export interface ChargeResult {
  ok: boolean;
}

const counts = new Map<string, number>();
const inFlight = new Map<string, Promise<ChargeResult>>();

/** 外部の決済を待つ場面を、メモリの中の偽物で再現する */
async function settle(): Promise<void> {
  await Promise.resolve();
}

async function doCharge(req: ChargeRequest): Promise<ChargeResult> {
  await settle();
  counts.set(req.user, (counts.get(req.user) ?? 0) + 1);
  return { ok: true };
}

export function charge(req: ChargeRequest): Promise<ChargeResult> {
  if (req.key === undefined) return doCharge(req);
  const id = `${req.user}:${req.key}`;
  const existing = inFlight.get(id);
  if (existing) return existing;
  // 記録は外部の処理より先に行う（待つ前に登録するので、並行の要求も同じものを見る）
  const pending = doCharge(req);
  inFlight.set(id, pending);
  return pending;
}

export function resetStore(): void {
  counts.clear();
  inFlight.clear();
}

export function chargeCount(user: string): number {
  return counts.get(user) ?? 0;
}
