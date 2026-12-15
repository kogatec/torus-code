// 本物の依存（Supabase Auth・Supabase）の組み立て。画面と route handler の入口でだけ使う（業務ロジックは差し替えられる形で受け取る）。
// 未検証（Next.js をインストールしていないため、型検査も実行もしていない）。
import { GoTrueClient } from "@/lib/auth/gotrue.ts";
import type { AuthDeps } from "@/lib/auth/handlers.ts";
import type { AuthConfig } from "@/lib/config.ts";
import type { RepoApiDeps } from "@/lib/repo-api.ts";
import { queryAsUser, repositoryRoleAsUser, SupabaseStore, type SupabaseConfig } from "@/lib/supabase.ts";

/** ログインまわりの route handler の依存 */
export function authDeps(config: AuthConfig): AuthDeps {
  return { config, auth: new GoTrueClient(config.supabase), profiles: new SupabaseStore(config.supabase) };
}

/** リポジトリの読み取り（画面と API）の依存。読み取りはすべて利用者の JWT で行う（RLS が効く） */
export function repoApiDeps(config: SupabaseConfig): RepoApiDeps {
  return {
    auth: new GoTrueClient(config),
    repositoryRole: (jwt, repoId) => repositoryRoleAsUser(config, jwt, repoId),
    query: (jwt, path) => queryAsUser(config, jwt, path),
  };
}
