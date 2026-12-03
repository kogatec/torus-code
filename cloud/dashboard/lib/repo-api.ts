// ダッシュボード用の読み取り API の業務ロジック。認可は DB の RLS（利用者の JWT で問い合わせる）に任せる。
import { buildTrend, type TrendEvent } from "./trend.ts";
import { fail, storeFailure, type ApiResult } from "./handlers.ts";
import { newContext, type RequestContext } from "./log.ts";

/** 利用者の JWT で PostgREST に問い合わせる関数（本番は queryAsUser。試験では偽物） */
export type UserQuery = (path: string) => Promise<Record<string, unknown>[]>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const TREND_LIMIT = 1000;

/** `Authorization: Bearer <JWT>` から JWT を取り出す。形が違えば null */
export function parseUserJwt(header: string | null | undefined): string | null {
  const m = /^Bearer (\S+)$/.exec(header ?? "");
  return m && JWT.test(m[1]) ? m[1] : null;
}

export function isRepoId(id: string): boolean {
  return UUID.test(id);
}

function asTrendEvent(r: Record<string, unknown>): TrendEvent {
  return {
    occurred_at: String(r.occurred_at),
    total: Number(r.total),
    blocking: Number(r.blocking),
    invalid_allows: Number(r.invalid_allows),
    by_principle: (r.by_principle ?? {}) as Record<string, number>,
  };
}

/**
 * GET /api/v1/repos/[id]/trend: audit.completed だけを使う。check.completed は差分の行だけの数なので、
 * 混ぜると値が跳ねる（全体の audit とは別物）。
 */
export async function handleTrend(query: UserQuery, repoId: string, ctx: RequestContext = newContext()): Promise<ApiResult> {
  if (!isRepoId(repoId)) return fail(ctx, 400, "invalid_repo_id");
  try {
    const select = "occurred_at,total,blocking,invalid_allows,by_principle";
    const found = await query(`events?select=${select}&repository_id=eq.${repoId}&type=eq.audit.completed&order=occurred_at.desc&limit=${TREND_LIMIT}`);
    return { status: 200, body: { ...buildTrend(found.map(asTrendEvent)) } };
  } catch (err) {
    return storeFailure(err, ctx);
  }
}

/** GET /api/v1/repos/[id]/allows: 最新の audit.completed で見えた torus-allow の一覧 */
export async function handleAllows(query: UserQuery, repoId: string, ctx: RequestContext = newContext()): Promise<ApiResult> {
  if (!isRepoId(repoId)) return fail(ctx, 400, "invalid_repo_id");
  try {
    const latest = await query(`events?select=event_id,occurred_at&repository_id=eq.${repoId}&type=eq.audit.completed&order=occurred_at.desc&limit=1`);
    const eventId = latest[0] ? String(latest[0].event_id) : null;
    if (eventId === null || !UUID.test(eventId)) return { status: 200, body: { event_id: null, allows: [] } };
    const allows = await query(
      `allows?select=principle,rule_id,file,line,reason&repository_id=eq.${repoId}&event_id=eq.${eventId}&order=file.asc,line.asc&limit=1000`,
    );
    return { status: 200, body: { event_id: eventId, occurred_at: latest[0].occurred_at, allows } };
  } catch (err) {
    return storeFailure(err, ctx);
  }
}
