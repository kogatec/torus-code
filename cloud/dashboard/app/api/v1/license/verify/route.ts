// 未検証。業務ロジックは lib/handlers.ts。
import { checkSupabaseEnv } from "@/lib/config.ts";
import { handleLicenseVerify } from "@/lib/handlers.ts";
import { notConfigured, toResponse } from "@/lib/http.ts";
import { SupabaseStore } from "@/lib/supabase.ts";

export const runtime = "nodejs";

const supabase = checkSupabaseEnv(process.env);

export async function POST(req: Request): Promise<Response> {
  if (supabase.config === null) return notConfigured(supabase.problems);
  const store = new SupabaseStore(supabase.config);
  return toResponse(await handleLicenseVerify(store, req.headers.get("authorization"), new Date()));
}
