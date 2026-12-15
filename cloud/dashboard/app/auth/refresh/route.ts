// セッションの更新（画面がアクセストークンの期限切れを見つけたときに送ってくる）。業務ロジックは lib/auth/handlers.ts。
// 未検証（Next.js をインストールしていないため、型検査も実行もしていない）。
import { authDeps } from "@/app/_lib/deps.ts";
import { parseCookieHeader } from "@/lib/auth/cookies.ts";
import { handleRefresh } from "@/lib/auth/handlers.ts";
import { checkAuthEnv } from "@/lib/config.ts";
import { notConfigured, toAuthResponse } from "@/lib/http.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const auth = checkAuthEnv(process.env);

/** GET /auth/refresh?next=：セッションを更新して next へ戻る。更新できなければログイン画面へ */
export async function GET(req: Request): Promise<Response> {
  if (auth.config === null) return notConfigured(auth.problems);
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  return toAuthResponse(await handleRefresh(authDeps(auth.config), new URL(req.url).searchParams, cookies));
}
