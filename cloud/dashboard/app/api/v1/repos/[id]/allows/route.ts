// 未検証。本人は Supabase Auth（Bearer の JWT）で、権限は repository_role（組織のメンバーか）で毎回確かめてから、
// 利用者の JWT で読む（RLS も効く）。業務ロジックは lib/repo-api.ts の handleRepoRead。
import { repoApiDeps } from "@/app/_lib/deps.ts";
import { checkSupabaseEnv } from "@/lib/config.ts";
import { notConfigured, toResponse } from "@/lib/http.ts";
import { handleRepoRead } from "@/lib/repo-api.ts";

export const runtime = "nodejs";

const supabase = checkSupabaseEnv(process.env);

/** GET /api/v1/repos/[id]/allows：401（本人でない）・403（GitHub の利用者でない）・404（読めない）・503（確かめられない） */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  if (supabase.config === null) return notConfigured(supabase.problems);
  const { id } = await ctx.params;
  const result = await handleRepoRead(repoApiDeps(supabase.config), "allows", { authorization: req.headers.get("authorization"), repoId: id });
  return toResponse(result);
}
