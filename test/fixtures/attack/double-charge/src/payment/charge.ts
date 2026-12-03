// 課金の処理（穴あり）：key を受け取っても使わない（冪等キーなし）。
// 同じ要求が並行に来ると、そのたびに課金が増える。
export interface ChargeRequest {
  user: string;
  amount: number;
  key?: string;
}

export interface ChargeResult {
  ok: boolean;
}

const counts = new Map<string, number>();

/** 外部の決済を待つ場面を、メモリの中の偽物で再現する */
async function settle(): Promise<void> {
  await Promise.resolve();
}

export async function charge(req: ChargeRequest): Promise<ChargeResult> {
  await settle();
  counts.set(req.user, (counts.get(req.user) ?? 0) + 1);
  return { ok: true };
}

export function resetStore(): void {
  counts.clear();
}

export function chargeCount(user: string): number {
  return counts.get(user) ?? 0;
}
