// route handler 共通の小さな道具。
import type { AuthResponse } from "./auth/handlers.ts";
import { newContext, type RequestContext } from "./log.ts";
import type { ApiResult } from "./handlers.ts";

export function toResponse(result: ApiResult): Response {
  return Response.json(result.body, { status: result.status });
}

/**
 * ログインまわりの結果を Response にする。リダイレクトは 303 で、Set-Cookie をすべて付ける。
 * どれもキャッシュさせず、Referer に code や state を残さない。
 */
export function toAuthResponse(result: AuthResponse): Response {
  const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (result.kind === "error") {
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify({ error: result.error, request_id: result.requestId }), { status: result.status, headers });
  }
  headers.set("Location", result.location);
  for (const cookie of result.cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/** 設定が欠けているときの 500。欠けている設定の名前をログに出す（応答には出さない） */
export function notConfigured(problems: string[], ctx: RequestContext = newContext()): Response {
  ctx.log({ level: "error", msg: "not configured", request_id: ctx.requestId, problems });
  return Response.json({ error: "not_configured", request_id: ctx.requestId }, { status: 500 });
}
