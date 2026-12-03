// データ層の入口（型だけ）。業務ロジックはこの型にだけ依存し、実装（Supabase）と試験用の偽物を差し替えられる。
import type { AllowRow, EventRow, RepositoryRow } from "./event-row.ts";
import type { Plan, SubscriptionChange } from "./stripe-plan.ts";

export interface ApiKeyRecord {
  keyHash: string;
  orgId: string;
  revokedAt: string | null;
}
export interface OrgRecord {
  id: string;
  plan: Plan;
}

/** 保存先の障害。元の原因は cause に持つ（応答には出さず、ログにだけ出す） */
export class StoreError extends Error {
  readonly code = "STORE_UNAVAILABLE";
}

export interface IngestStore {
  findKeyByPrefix(prefix: string): Promise<ApiKeyRecord | null>;
  getOrg(orgId: string): Promise<OrgRecord | null>;
  /** リポジトリの登録・イベント・allows を1つのトランザクションで入れる。同じ組織で同じ event_id が既にあれば false */
  ingest(repo: RepositoryRow, event: EventRow, allows: AllowRow[]): Promise<boolean>;
}

export interface BillingStore {
  /**
   * Stripe のイベントの記録と、プランの反映を1つのトランザクションで行う（change が null なら記録だけ）。
   * created は Stripe のイベントの created（秒）。購読の状態は、より新しい created のときだけ更新する。
   * 同じイベント ID が処理済みなら false。顧客に対応する組織がなければ StoreError。
   */
  applyStripeEvent(eventId: string, eventType: string, created: number, change: SubscriptionChange | null): Promise<boolean>;
}
