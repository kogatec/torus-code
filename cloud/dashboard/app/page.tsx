// 未検証（型検査も実行もしていない）。ログインした人の最初の画面：自分（GitHub のアカウント）・読めるリポジトリの一覧・ログアウト。
import { requireSignedIn } from "@/app/_lib/page-auth.ts";
import { checkAuthEnv } from "@/lib/config.ts";
import { newContext } from "@/lib/log.ts";
import { handleRepoList, type RepoSummary } from "@/lib/repo-api.ts";
import { queryAsUser } from "@/lib/supabase.ts";

export const dynamic = "force-dynamic";

// 起動時（モジュールの読み込み時）に1度だけ検証する
const auth = checkAuthEnv(process.env);

function RepoList({ repos }: { repos: RepoSummary[] }): React.JSX.Element {
  if (repos.length === 0) return <p>読めるリポジトリはまだありません（組織に加わると、ここに出ます）。</p>;
  return (
    <ul>
      {repos.map((r) => (
        <li key={r.id}>
          <a href={`/repos/${r.id}`}>{r.name}</a>
          {r.github_repo !== null && <span>（{r.github_repo}）</span>}
        </li>
      ))}
    </ul>
  );
}

/** ログインを求める。本人は毎回 Supabase Auth に確かめ、リポジトリは利用者の権限（RLS）で読む */
export default async function HomePage(): Promise<React.JSX.Element> {
  const config = auth.config;
  if (config === null) return <main>Not configured.</main>;
  const session = await requireSignedIn(config, "/");
  if (session === null) return <main>読み込めませんでした。</main>;

  const { github } = session.user;
  const listed = await handleRepoList((path) => queryAsUser(config.supabase, session.accessToken, path), newContext());
  const repos = listed.status === 200 ? (listed.body.repositories as RepoSummary[]) : null;

  return (
    <main style={{ fontFamily: "system-ui", maxWidth: 880, margin: "2rem auto", padding: "0 1rem" }}>
      <header style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
        {github.avatarUrl !== null && <img src={github.avatarUrl} alt="" width={32} height={32} style={{ borderRadius: "50%" }} />}
        <span>
          @{github.login}
          {github.name !== null && `（${github.name}）`}
        </span>
        <form method="post" action="/auth/logout" style={{ marginLeft: "auto" }}>
          <button type="submit">ログアウト</button>
        </form>
      </header>
      <h1>リポジトリ</h1>
      {repos === null ? <p>読み込めませんでした。</p> : <RepoList repos={repos} />}
    </main>
  );
}
