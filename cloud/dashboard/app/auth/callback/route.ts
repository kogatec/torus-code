// Supabase Auth（GitHub）からの戻り先。state の確認・code の交換・profiles の登録は lib/auth/handlers.ts。
// 未検証（Next.js をインストールしていないため、型検査も実行もしていない）。
import { authDeps } from "@/app/_lib/deps.ts";
import { parseCookieHeader } from "@/lib/auth/cookies.ts";
import { handleCallback } from "@/lib/auth/handlers.ts";
import { checkAuthEnv } from "@/lib/config.ts";
import { notConfigured, toAuthResponse } from "@/lib/http.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const auth = checkAuthEnv(process.env);

/** GET /auth/callback?code=&state=：ログインを終えて戻り先へ。どこかで断れば、セッションの Cookie を付けずにログイン画面へ */
export async function GET(req: Request): Promise<Response> {
  if (auth.config === null) return notConfigured(auth.problems);
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  return toAuthResponse(await handleCallback(authDeps(auth.config), new URL(req.url).searchParams, cookies));
}
