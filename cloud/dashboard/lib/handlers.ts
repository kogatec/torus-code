// API の業務ロジック（HTTP の枠に依存しない）。route handler はこれを呼んで結果を返すだけ。
import { keyMatches, parseBearer, prefixOf } from "./api-key.ts";
import { BodyTooLargeError } from "./body.ts";
import { validateEvent } from "./event.ts";
import { toAllowRows, toEventRow, toRepositoryRow } from "./event-row.ts";
import { describeError, newContext, type RequestContext } from "./log.ts";
import { planChangeFromEvent } from "./stripe-plan.ts";
import { StoreError, type BillingStore, type IngestStore } from "./store.ts";

export interface ApiResult {
  status: number;
  body: Record<string, unknown>;
}

/** 本文の上限。allows 1000 件でもこの範囲に収まる */
export const MAX_BODY_BYTES = 2_000_000;
const LICENSE_TTL_MS = 24 * 60 * 60 * 1000;
const TEAM_FEATURES = ["pack:pro-fintech-web3", "cloud:dashboard"];

/** エラー応答。request_id はログと同じ。詳細（cause）は応答に出さない */
export function fail(ctx: RequestContext, status: number, error: string, extra: Record<string, unknown> = {}): ApiResult {
  return { status, body: { error, request_id: ctx.requestId, ...extra } };
}

type Auth = { ok: true; orgId: string } | { ok: false; result: ApiResult };

/** Bearer の鍵を照合する。失敗の理由は区別せず 401（鍵の存在を探られないため） */
async function authenticate(store: IngestStore, authorization: string | null, ctx: RequestContext): Promise<Auth> {
  const token = parseBearer(authorization);
  const prefix = token === null ? null : prefixOf(token);
  if (token === null || prefix === null) return { ok: false, result: fail(ctx, 401, "unauthorized") };
  const record = await store.findKeyByPrefix(prefix);
  const valid = record !== null && record.revokedAt === null && keyMatches(token, record.keyHash);
  if (!valid) return { ok: false, result: fail(ctx, 401, "unauthorized") };
  return { ok: true, orgId: record.orgId };
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** 保存先の障害は 503 にしてログに出す。ほかのエラー（バグ）は投げ直す */
export function storeFailure(err: unknown, ctx: RequestContext, status = 503, error = "service_unavailable"): ApiResult {
  if (!(err instanceof StoreError)) throw err;
  ctx.log({ level: "error", msg: "store failure", request_id: ctx.requestId, err: describeError(err) });
  return fail(ctx, status, error);
}

export interface IngestRequest {
  authorization: string | null;
  contentLength: number | null;
  /** 上限つきで本文を読む。上限を超えたら BodyTooLargeError を投げる */
  readBody: () => Promise<string>;
}

/** POST /v1/events: 202 保存・200 重複・400 形が違う・401 鍵が違う・402 プランに含まれない・413 大きすぎる */
export async function handleIngest(store: IngestStore, req: IngestRequest, ctx: RequestContext = newContext()): Promise<ApiResult> {
  try {
    const auth = await authenticate(store, req.authorization, ctx);
    if (!auth.ok) return auth.result;
    const org = await store.getOrg(auth.orgId);
    if (org === null) return fail(ctx, 401, "unauthorized");
    if (org.plan !== "team") return fail(ctx, 402, "plan_required");

    // 認証のあとで本文を読む。宣言の大きさで先に断り、本文は上限つきで読む
    if (req.contentLength !== null && req.contentLength > MAX_BODY_BYTES) return fail(ctx, 413, "payload_too_large");
    let text: string;
    try {
      text = await req.readBody();
    } catch (err) {
      if (err instanceof BodyTooLargeError) return fail(ctx, 413, "payload_too_large");
      throw err;
    }

    const json = parseJson(text);
    if (!json.ok) return fail(ctx, 400, "invalid_json");
    const checked = validateEvent(json.value);
    if (!checked.ok) return fail(ctx, 400, "invalid_event", { details: checked.errors.slice(0, 20) });

    const stored = await store.ingest(
      toRepositoryRow(checked.event, auth.orgId),
      toEventRow(checked.event, auth.orgId),
      toAllowRows(checked.event),
    );
    return stored ? { status: 202, body: { status: "stored" } } : { status: 200, body: { status: "duplicate" } };
  } catch (err) {
    return storeFailure(err, ctx);
  }
}

/** POST /v1/license/verify: 約束どおり { plan, features, expires_at } */
export async function handleLicenseVerify(
  store: IngestStore,
  authorization: string | null,
  now: Date,
  ctx: RequestContext = newContext(),
): Promise<ApiResult> {
  try {
    const auth = await authenticate(store, authorization, ctx);
    if (!auth.ok) return auth.result;
    const org = await store.getOrg(auth.orgId);
    if (org === null) return fail(ctx, 401, "unauthorized");
    const features = org.plan === "team" ? TEAM_FEATURES : [];
    return {
      status: 200,
      body: { plan: org.plan, features, expires_at: new Date(now.getTime() + LICENSE_TTL_MS).toISOString() },
    };
  } catch (err) {
    return storeFailure(err, ctx);
  }
}

export interface WebhookDeps {
  store: BillingStore;
  teamPriceIds: ReadonlySet<string>;
  /** 生の本文と署名ヘッダーから、署名を確かめたイベントを返す。署名が違えば投げる（Stripe の constructEvent） */
  verify: (rawBody: string, signature: string) => unknown;
}

function eventMeta(event: unknown): { id: string; type: string; created: number } | null {
  if (typeof event !== "object" || event === null) return null;
  const rec = event as Record<string, unknown>;
  const ok = typeof rec.id === "string" && typeof rec.type === "string" && typeof rec.created === "number" && Number.isFinite(rec.created);
  return ok ? { id: rec.id as string, type: rec.type as string, created: rec.created as number } : null;
}

/** POST /api/stripe/webhook: 署名が違えば 400、処理済みなら 200（重複）、反映できなければ 500（Stripe が再送する） */
export async function handleStripeWebhook(
  deps: WebhookDeps,
  rawBody: string,
  signature: string | null,
  ctx: RequestContext = newContext(),
): Promise<ApiResult> {
  if (!signature) return fail(ctx, 400, "missing_signature");
  let event: unknown;
  try {
    event = deps.verify(rawBody, signature);
  } catch {
    return fail(ctx, 400, "invalid_signature");
  }
  const meta = eventMeta(event);
  if (meta === null) return fail(ctx, 400, "invalid_event");
  const change = planChangeFromEvent(event, deps.teamPriceIds);
  try {
    const applied = await deps.store.applyStripeEvent(meta.id, meta.type, meta.created, change.kind === "subscription" ? change : null);
    return { status: 200, body: { status: applied ? "processed" : "duplicate" } };
  } catch (err) {
    return storeFailure(err, ctx, 500, "apply_failed");
  }
}
