// 未検証。認可は RLS（利用者の JWT で問い合わせる）。業務ロジックは lib/repo-api.ts。
import { checkSupabaseEnv } from "@/lib/config.ts";
import { notConfigured, toResponse } from "@/lib/http.ts";
import { handleAllows, parseUserJwt } from "@/lib/repo-api.ts";
import { queryAsUser } from "@/lib/supabase.ts";

export const runtime = "nodejs";

const supabase = checkSupabaseEnv(process.env);

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  if (supabase.config === null) return notConfigured(supabase.problems);
  const config = supabase.config;
  const jwt = parseUserJwt(req.headers.get("authorization"));
  if (jwt === null) return Response.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  return toResponse(await handleAllows((path) => queryAsUser(config, jwt, path), id));
}
