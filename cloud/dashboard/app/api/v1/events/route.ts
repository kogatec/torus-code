// 未検証（Next.js をインストールしていないため型検査も実行もしていない）。業務ロジックは lib/handlers.ts。
import { contentLengthOf, readLimitedText } from "@/lib/body.ts";
import { checkSupabaseEnv } from "@/lib/config.ts";
import { handleIngest, MAX_BODY_BYTES } from "@/lib/handlers.ts";
import { notConfigured, toResponse } from "@/lib/http.ts";
import { SupabaseStore } from "@/lib/supabase.ts";

export const runtime = "nodejs";

// 起動時（モジュールの読み込み時）に1度だけ検証する
const supabase = checkSupabaseEnv(process.env);

export async function POST(req: Request): Promise<Response> {
  if (supabase.config === null) return notConfigured(supabase.problems);
  const result = await handleIngest(new SupabaseStore(supabase.config), {
    authorization: req.headers.get("authorization"),
    contentLength: contentLengthOf(req),
    readBody: () => readLimitedText(req, MAX_BODY_BYTES),
  });
  return toResponse(result);
}
