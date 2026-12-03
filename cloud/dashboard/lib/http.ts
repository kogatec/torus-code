// route handler 共通の小さな道具。
import { newContext, type RequestContext } from "./log.ts";
import type { ApiResult } from "./handlers.ts";

export function toResponse(result: ApiResult): Response {
  return Response.json(result.body, { status: result.status });
}

/** 設定が欠けているときの 500。欠けている設定の名前をログに出す（応答には出さない） */
export function notConfigured(problems: string[], ctx: RequestContext = newContext()): Response {
  ctx.log({ level: "error", msg: "not configured", request_id: ctx.requestId, problems });
  return Response.json({ error: "not_configured", request_id: ctx.requestId }, { status: 500 });
}
