// 画面と API の入口での本人の確認（業務ロジック）。毎回サーバー側で GoTrue に確かめ、既定は拒否。
// リポジトリを読めるかどうか（権限）は lib/repo-api.ts の checkRepoAccess。
import { fail, storeFailure, type ApiResult } from "../handlers.ts";
import { describeError, type RequestContext } from "../log.ts";
import { StoreError } from "../store.ts";
import { loginPath, refreshPath, safeNextPath } from "./flow.ts";
import { asSignedInUser, AuthRejectedError, nextSessionStep, type AuthApi, type CookieTokens, type SignedInUser } from "./session.ts";

export interface PageRequest {
  tokens: CookieTokens;
  /** 今の画面のパス（ログインや更新の後に戻る先） */
  path: string;
  nowMs: number;
}

export type PageAccess =
  | { kind: "signed_in"; user: SignedInUser; accessToken: string }
  | { kind: "redirect"; location: string }
  | { kind: "unavailable" };

export type ApiAccess = { ok: true; user: SignedInUser; accessToken: string } | { ok: false; result: ApiResult };

/**
 * 画面の入口。アクセストークンが期限内なら GoTrue に本人を確かめ（署名・期限・ログアウト済みでないか）、
 * 期限が近い・切れたなら更新へ、トークンがなければログインへ送る。GitHub の identity がなければログインへ（github_required）。
 * 断られたら更新ではなくログインへ送る（更新したばかりのトークンが断られても、行き来が止まるように）。
 */
export async function checkPageAccess(auth: AuthApi, request: PageRequest, ctx: RequestContext): Promise<PageAccess> {
  const next = safeNextPath(request.path);
  const step = nextSessionStep(request.tokens, request.nowMs);
  if (step.kind === "login") return { kind: "redirect", location: loginPath(next) };
  if (step.kind === "refresh") return { kind: "redirect", location: refreshPath(next) };
  try {
    const user = asSignedInUser(await auth.getUser(step.accessToken));
    if (user === null) return { kind: "redirect", location: loginPath(next, "github_required") };
    return { kind: "signed_in", user, accessToken: step.accessToken };
  } catch (err) {
    if (err instanceof AuthRejectedError) return { kind: "redirect", location: loginPath(next) };
    if (!(err instanceof StoreError)) throw err;
    ctx.log({ level: "error", msg: "session check failed", request_id: ctx.requestId, err: describeError(err) });
    return { kind: "unavailable" };
  }
}

/** API の入口。Bearer の JWT を GoTrue に確かめる。なし・断られたら 401、GitHub の利用者でなければ 403、確かめられなければ 503 */
export async function checkApiAccess(auth: AuthApi, jwt: string | null, ctx: RequestContext): Promise<ApiAccess> {
  if (jwt === null) return { ok: false, result: fail(ctx, 401, "unauthorized") };
  try {
    const user = asSignedInUser(await auth.getUser(jwt));
    if (user === null) return { ok: false, result: fail(ctx, 403, "forbidden") };
    return { ok: true, user, accessToken: jwt };
  } catch (err) {
    if (err instanceof AuthRejectedError) return { ok: false, result: fail(ctx, 401, "unauthorized") };
    return { ok: false, result: storeFailure(err, ctx) };
  }
}
