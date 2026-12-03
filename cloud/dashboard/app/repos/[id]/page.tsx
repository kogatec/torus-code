// 未検証（型検査も実行もしていない）。リポジトリごとの違反の推移と、torus-allow の一覧だけ。
// 利用者の Supabase アクセストークンが Cookie `sb-access-token` にある前提（ログイン画面は未実装）。
import { cookies } from "next/headers";
import { handleAllows, handleTrend, parseUserJwt } from "@/lib/repo-api.ts";
import { checkSupabaseEnv } from "@/lib/config.ts";
import { queryAsUser } from "@/lib/supabase.ts";
import type { Trend } from "@/lib/trend.ts";

export const dynamic = "force-dynamic";

const supabase = checkSupabaseEnv(process.env);

interface AllowItem {
  principle: string;
  rule_id: string;
  file: string;
  line: number;
  reason: string | null;
}

export default async function RepoPage({ params }: { params: Promise<{ id: string }> }): Promise<React.JSX.Element> {
  const { id } = await params;
  const token = (await cookies()).get("sb-access-token")?.value;
  const jwt = parseUserJwt(token ? `Bearer ${token}` : null);
  if (jwt === null) return <main>ログインが必要です。</main>;

  const config = supabase.config;
  if (config === null) return <main>Not configured.</main>;
  const query = (path: string) => queryAsUser(config, jwt, path);
  const [trendResult, allowsResult] = await Promise.all([handleTrend(query, id), handleAllows(query, id)]);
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
