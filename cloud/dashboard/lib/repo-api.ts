// ダッシュボード用の読み取り API の業務ロジック。
// 本人は GoTrue で（lib/auth/guard.ts）、リポジトリの権限は repository_role（組織のメンバーか）で毎回確かめてから読む。
// 読み取りそのものも利用者の JWT で行うので、DB の RLS が二重に効く。
import { checkApiAccess } from "./auth/guard.ts";
import type { AuthApi } from "./auth/session.ts";
import { buildTrend, type TrendEvent } from "./trend.ts";
import { fail, storeFailure, type ApiResult } from "./handlers.ts";
import { newContext, type RequestContext } from "./log.ts";

/** 利用者の JWT で PostgREST に問い合わせる関数（本番は queryAsUser。試験では偽物） */
export type UserQuery = (path: string) => Promise<Record<string, unknown>[]>;
/** 利用者の JWT で、リポジトリでの自分の役割を聞く関数（本番は repositoryRoleAsUser。メンバーでなければ null） */
export type RepoRoleLookup = (repoId: string) => Promise<string | null>;
export type RepoAccess = { ok: true; role: string } | { ok: false; result: ApiResult };

/** リポジトリのデータを読める役割（members.role）。役割を足すときは、マイグレーションの members.role の check と一緒に変える */
export const READ_ROLES: ReadonlySet<string> = new Set(["owner", "member"]);

export interface RepoApiDeps {
  auth: AuthApi;
  repositoryRole: (jwt: string, repoId: string) => Promise<string | null>;
  query: (jwt: string, path: string) => Promise<Record<string, unknown>[]>;
}
export interface RepoReadRequest {
  authorization: string | null;
  repoId: string;
}
export interface RepoSummary {
  id: string;
  name: string;
  github_repo: string | null;
}
const REPO_LIST_LIMIT = 200;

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

/**
 * リポジトリを読めるか。ID の形が違えば 400、メンバーでない・リポジトリがない・読めない役割はどれも 404（有無を明かさない）、
 * 確かめられなければ 503。通ったときだけ ok（既定は拒否）。
 */
export async function checkRepoAccess(lookup: RepoRoleLookup, repoId: string, ctx: RequestContext = newContext()): Promise<RepoAccess> {
  if (!isRepoId(repoId)) return { ok: false, result: fail(ctx, 400, "invalid_repo_id") };
  try {
    const role = await lookup(repoId);
    if (role === null || !READ_ROLES.has(role)) return { ok: false, result: fail(ctx, 404, "not_found") };
    return { ok: true, role };
  } catch (err) {
    return { ok: false, result: storeFailure(err, ctx) };
  }
}

/** GET /api/v1/repos/[id]/{trend,allows}: 本人（GoTrue）→ 権限（repository_role）→ 読み取り（RLS）の順に確かめる。どこかで断れば中身は返さない */
export async function handleRepoRead(
  deps: RepoApiDeps,
  kind: "trend" | "allows",
  request: RepoReadRequest,
  ctx: RequestContext = newContext(),
): Promise<ApiResult> {
  const access = await checkApiAccess(deps.auth, parseUserJwt(request.authorization), ctx);
  if (!access.ok) return access.result;
  const jwt = access.accessToken;
  const repo = await checkRepoAccess((repoId) => deps.repositoryRole(jwt, repoId), request.repoId, ctx);
  if (!repo.ok) return repo.result;
  const query: UserQuery = (path) => deps.query(jwt, path);
  return kind === "trend" ? handleTrend(query, request.repoId, ctx) : handleAllows(query, request.repoId, ctx);
}

/** 自分が読めるリポジトリの一覧（RLS で、自分が members にいる組織のものだけが返る） */
export async function handleRepoList(query: UserQuery, ctx: RequestContext = newContext()): Promise<ApiResult> {
  try {
    const found = await query(`repositories?select=id,name,github_repo&order=name.asc&limit=${REPO_LIST_LIMIT}`);
    const repositories: RepoSummary[] = found
      .filter((r) => typeof r.id === "string" && isRepoId(r.id))
      .map((r) => ({ id: String(r.id), name: String(r.name), github_repo: typeof r.github_repo === "string" ? r.github_repo : null }));
    return { status: 200, body: { repositories } };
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
