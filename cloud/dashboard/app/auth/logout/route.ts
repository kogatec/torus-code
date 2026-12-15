// ログアウト（POST だけ。同じオリジンからのものだけ受ける）。業務ロジックは lib/auth/handlers.ts。
// 未検証（Next.js をインストールしていないため、型検査も実行もしていない）。
import { authDeps } from "@/app/_lib/deps.ts";
import { parseCookieHeader } from "@/lib/auth/cookies.ts";
import { handleLogout } from "@/lib/auth/handlers.ts";
import { checkAuthEnv } from "@/lib/config.ts";
import { notConfigured, toAuthResponse } from "@/lib/http.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const auth = checkAuthEnv(process.env);

/** POST /auth/logout：このセッションを終え、Cookie を消してログイン画面へ。ほかのオリジンからは 403 */
export async function POST(req: Request): Promise<Response> {
  if (auth.config === null) return notConfigured(auth.problems);
  const request = { origin: req.headers.get("origin"), fetchSite: req.headers.get("sec-fetch-site") };
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  return toAuthResponse(await handleLogout(authDeps(auth.config), request, cookies));
}
