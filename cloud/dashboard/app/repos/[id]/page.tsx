// 未検証（型検査も実行もしていない）。リポジトリごとの違反の推移と、torus-allow の一覧だけ。
// ログインを求め（Cookie のセッションを毎回 Supabase Auth に確かめる）、組織のメンバーでなければ 404（repository_role）。
// 読み取りは利用者の JWT で行う（RLS も効く）。
import { notFound } from "next/navigation";
import { requireSignedIn } from "@/app/_lib/page-auth.ts";
import { checkAuthEnv } from "@/lib/config.ts";
import { newContext } from "@/lib/log.ts";
import { checkRepoAccess, handleAllows, handleTrend } from "@/lib/repo-api.ts";
import { queryAsUser, repositoryRoleAsUser } from "@/lib/supabase.ts";
import type { Trend } from "@/lib/trend.ts";

export const dynamic = "force-dynamic";

// 起動時（モジュールの読み込み時）に1度だけ検証する
const auth = checkAuthEnv(process.env);

interface AllowItem {
  principle: string;
  rule_id: string;
  file: string;
  line: number;
  reason: string | null;
}

/** 本人（Supabase Auth）→ 権限（組織のメンバーか）→ 読み取り（RLS）の順に、毎回確かめる。どこかで断れば中身は出さない */
export default async function RepoPage({ params }: { params: Promise<{ id: string }> }): Promise<React.JSX.Element> {
  const { id } = await params;
  const config = auth.config;
  if (config === null) return <main>Not configured.</main>;
  const session = await requireSignedIn(config, `/repos/${encodeURIComponent(id)}`);
  if (session === null) return <main>読み込めませんでした。</main>;

  const jwt = session.accessToken;
  const ctx = newContext();
  const access = await checkRepoAccess((repoId) => repositoryRoleAsUser(config.supabase, jwt, repoId), id, ctx);
  // 形の違う ID・メンバーでない・リポジトリがない、は区別せずに見つからない扱い（有無を明かさない）
  if (!access.ok && access.result.status !== 503) notFound();
  if (!access.ok) return <main>読み込めませんでした。</main>;

  const query = (path: string) => queryAsUser(config.supabase, jwt, path);
  const [trendResult, allowsResult] = await Promise.all([handleTrend(query, id, ctx), handleAllows(query, id, ctx)]);
  if (trendResult.status !== 200 || allowsResult.status !== 200) return <main>読み込めませんでした。</main>;

  const trend = trendResult.body as unknown as Trend;
  const allows = (allowsResult.body.allows ?? []) as AllowItem[];

  return (
    <main style={{ fontFamily: "system-ui", maxWidth: 880, margin: "2rem auto", padding: "0 1rem" }}>
      <h1>違反の推移</h1>
      <table>
        <thead>
          <tr><th>日付</th><th>指摘</th><th>必須</th><th>理由のない例外</th><th>前日比</th></tr>
        </thead>
        <tbody>
          {trend.points.map((p) => (
            <tr key={p.day}>
              <td>{p.day}</td><td>{p.total}</td><td>{p.blocking}</td><td>{p.invalid_allows}</td>
              <td>{p.delta_total === null ? "-" : p.delta_total}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h1>torus-allow の一覧</h1>
      <table>
        <thead>
          <tr><th>原則</th><th>ルール</th><th>場所</th><th>理由</th></tr>
        </thead>
        <tbody>
          {allows.map((a) => (
            <tr key={`${a.file}:${a.line}:${a.principle}`}>
              <td>{a.principle}</td><td>{a.rule_id}</td><td>{a.file}:{a.line}</td>
              <td>{a.reason ?? "（理由なし）"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
