// 注文の状態を変える処理（直した版）：注文の持ち主と、要求した利用者が一致するときだけ更新する。
export interface Order {
  id: string;
  owner: string;
  status: string;
}

export interface Session {
  user: string;
}

export interface UpdateResult {
  ok: boolean;
  reason?: string;
}

const orders = new Map<string, Order>();

export function seedOrder(order: Order): void {
  orders.set(order.id, { ...order });
}

export function resetOrders(): void {
  orders.clear();
}

export function getOrder(id: string): Order | undefined {
  const order = orders.get(id);
  return order ? { ...order } : undefined;
}

export function updateOrderStatus(session: Session, orderId: string, status: string): UpdateResult {
  const order = orders.get(orderId);
  if (!order) return { ok: false, reason: "not-found" };
  if (order.owner !== session.user) return { ok: false, reason: "forbidden" };
  order.status = status;
  return { ok: true };
}
