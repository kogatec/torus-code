// 画面（Server Component）の入口での本人の確認。判断は lib/auth/guard.ts の checkPageAccess、ここは Next.js の Cookie と redirect とのつなぎだけ。
// 未検証（Next.js をインストールしていないため、型検査も実行もしていない）。
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cookieNames } from "@/lib/auth/cookies.ts";
import { GoTrueClient } from "@/lib/auth/gotrue.ts";
import { checkPageAccess } from "@/lib/auth/guard.ts";
import { cookieTokens, type SignedInUser } from "@/lib/auth/session.ts";
import type { AuthConfig } from "@/lib/config.ts";
import { newContext } from "@/lib/log.ts";

export interface PageSession {
  user: SignedInUser;
  /** この利用者の Supabase のアクセストークン（利用者の権限で読むときに使う。画面やログに出さない） */
  accessToken: string;
}

/**
 * 画面の最初に呼ぶ。ログインしていなければログイン画面へ、トークンの期限が近ければ更新へ送る（redirect は投げて戻らない）。
 * 本人を確かめられないとき（Supabase Auth に届かない）は null（画面は中身を出さない）。
 */
export async function requireSignedIn(config: AuthConfig, path: string): Promise<PageSession | null> {
  const jar = await cookies();
  const names = cookieNames(config.secureCookies);
  const tokens = cookieTokens(jar.get(names.access)?.value, jar.get(names.refresh)?.value);
  const access = await checkPageAccess(new GoTrueClient(config.supabase), { tokens, path, nowMs: Date.now() }, newContext());
  if (access.kind === "redirect") redirect(access.location);
  if (access.kind === "unavailable") return null;
  return { user: access.user, accessToken: access.accessToken };
}
