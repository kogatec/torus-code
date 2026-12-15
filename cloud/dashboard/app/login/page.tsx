// 未検証（型検査も実行もしていない）。ログイン画面：「GitHub で続ける」だけ（はじめての人は、そのまま登録になる）。
// ここでは本人を確かめず、自動で先へも送らない（ログインと画面の間で行き来が止まらなくなるのを避ける）。
import { isLoginError, safeNextPath, type LoginError } from "@/lib/auth/flow.ts";

export const dynamic = "force-dynamic";

const MESSAGES: Record<LoginError, string> = {
  denied: "GitHub で許可されなかったため、ログインできませんでした。",
  retry: "ログインの手続きを確かめられませんでした（時間切れか、別のタブで始め直したかもしれません）。もう一度お試しください。",
  github_required: "GitHub のアカウントでログインしてください。",
  unavailable: "いまはログインできません。しばらくしてからお試しください。",
};

type SearchParams = Record<string, string | string[] | undefined>;

function single(value: string | string[] | undefined): string | null {
  return typeof value === "string" ? value : null;
}

/** ログイン画面。error と next はクエリから受け取るが、決まった値と同じオリジンのパスしか使わない */
export default async function LoginPage({ searchParams }: { searchParams: Promise<SearchParams> }): Promise<React.JSX.Element> {
  const params = await searchParams;
  const next = safeNextPath(single(params.next));
  const error = single(params.error);
  const message = isLoginError(error) ? MESSAGES[error] : null;
  const isLoggedOut = single(params.logged_out) === "1";
  const startHref = `/auth/github?${new URLSearchParams({ next }).toString()}`;

  return (
    <main style={{ fontFamily: "system-ui", maxWidth: 480, margin: "4rem auto", padding: "0 1rem" }}>
      <h1>Torus Cloud</h1>
      {isLoggedOut && <p role="status">ログアウトしました。</p>}
      {message !== null && <p role="alert">{message}</p>}
      {/* Link ではなく a を使う（Link は先読みでログインの手続きを始めてしまうため） */}
      <p>
        <a href={startHref} style={{ display: "inline-block", padding: "0.6rem 1.2rem", border: "1px solid #1f2328", borderRadius: 6 }}>
          GitHub で続ける
        </a>
      </p>
      <p>はじめての方は、GitHub のアカウントでそのまま登録されます（登録とログインは同じボタンです）。</p>
    </main>
  );
}
