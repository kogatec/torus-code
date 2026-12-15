// 「GitHub で続ける」の入口（はじめての人はここから登録になる）。業務ロジックは lib/auth/handlers.ts。
// 未検証（Next.js をインストールしていないため、型検査も実行もしていない）。
import { authDeps } from "@/app/_lib/deps.ts";
import { handleLoginStart } from "@/lib/auth/handlers.ts";
import { checkAuthEnv } from "@/lib/config.ts";
import { notConfigured, toAuthResponse } from "@/lib/http.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 起動時（モジュールの読み込み時）に1度だけ、ログインに要る設定をまとめて検証する
const auth = checkAuthEnv(process.env);

/** GET /auth/github?next=：Supabase Auth（→ GitHub）の同意画面へ送る。戻り先 next は同じオリジンのパスだけ */
export function GET(req: Request): Response {
  if (auth.config === null) return notConfigured(auth.problems);
  return toAuthResponse(handleLoginStart(authDeps(auth.config), new URL(req.url).searchParams));
}
