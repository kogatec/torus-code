# Torus Cloud（MVP の雛形）

Torus Code の違反を、GitHub の PR でマージを止める形と、最小のダッシュボードで見せるための雛形です。約束（CLI との取り決め）は `contracts/` にあります（この雛形では変えていません）。

## 何があるか

| 場所 | 中身 | 状態 |
|---|---|---|
| `contracts/` | イベントの JSON Schema と取り決め | 親が書いた（変更なし） |
| `github/action.yml` | PR の差分を検査する composite Action | 未検証（GitHub 上で動かしていない） |
| `github/gate.ts` | 判定（blocking・errors・理由のない torus-allow で失敗）、要約、`::error` 注釈 | テスト済み |
| `github/workflow-example.yml` | 利用者が置く例（`contents: read` のみ） | 未検証 |
| `github/README.md` | 使い方、`--diff` を使う理由、ブランチ保護の手順 | |
| `github/APP-DESIGN.md` | GitHub App 版の設計（実装なし） | |
| `dashboard/supabase/migrations/0001_init.sql` | 表・RLS・冪等の書き込み関数 | 手元の PostgreSQL 16 に流せることだけ確かめた（Supabase には流していない） |
| `dashboard/supabase/migrations/0002_github_users.sql` | GitHub で登録した利用者（`profiles`）・`upsert_profile`・`repository_role`・RLS | 手元の PostgreSQL 16 で確かめた（下記）。Supabase には流していない |
| `dashboard/lib/*.ts` | 検証・鍵の照合・行への変換・推移の集計・Stripe→プラン・API の業務ロジック | テスト済み |
| `dashboard/lib/auth/*.ts` | GitHub でのログイン：PKCE と state・Cookie・GoTrue の応答の検証・コールバック・更新・ログアウト・画面と API の入口の確認 | テスト済み |
| `dashboard/app/**` | route handler（薄い）と画面（ログイン・最初の画面・推移と torus-allow の一覧） | 未検証（実行していない。型は Next.js と React の最小の代役でだけ確かめた） |

画面: `/login`（GitHub で続ける）、`/`（自分と読めるリポジトリ）、`/repos/[id]`（推移・torus-allow の一覧）。
ログイン: `GET /auth/github`、`GET /auth/callback`、`GET /auth/refresh`、`POST /auth/logout`。
API: `POST /api/v1/events`、`POST /api/v1/license/verify`、`GET /api/v1/repos/[id]/trend`、`GET /api/v1/repos/[id]/allows`、`POST /api/stripe/webhook`。
注意：約束の `{endpoint}/v1/events` は、この雛形では `/api/v1/events` です。CLI には環境変数 `TORUS_ENDPOINT=https://<ホスト>/api`（Actions の secrets か vars）で渡す（コミットされる `.torus/cloud.json` には書かない：PR で書き換えられると、CI の `TORUS_API_KEY` が相手のホストへ届くため）。または、`next.config` の rewrite で `/v1/*` を `/api/v1/*` に向けてください。

## 何を確かめたか

- `node --test "cloud/**/*.test.ts"` で 104 件が通る（依存なし）。
  - 判定の分岐、注釈のエスケープ、イベントの検証（約束の JSON Schema の各制約）、鍵の照合、冪等（202→200）、401/402/400/503、Stripe の署名（偽の検証関数）と重複・再送、プランの変換、推移の集計、Supabase 呼び出しのタイムアウトと失敗。
  - ログイン（47 件）：設定の検証、Cookie の属性とヘッダーを壊す値、PKCE（RFC 7636 の例）、state の照合、戻り先の制限（オープンリダイレクト）、GoTrue の応答の検証（user_metadata を使わない）、コールバックの成功と失敗（state の違い・Cookie なし・拒否・交換の失敗・GitHub 以外・登録の失敗）、更新、ログアウト（ほかのオリジンの拒否）、画面と API の入口（本人→権限→読み取りの順、既定は拒否）、GoTrue と PostgREST への呼び出しの形、ログに秘密が出ないこと（壊れた応答の本文も含めて）。
- 型：`lib/`・`test/` は TypeScript 6.0.3 の `tsc --noEmit`（strict・未使用の変数も見る）で通る。`app/` は Next.js と React の型がないので、`next/headers`・`next/navigation`・JSX の最小の代役を置いて通しただけ（要素の属性までは見ていない）。
- SQL：手元の PostgreSQL 16 に、Supabase の最小の代役（`auth.users`・`auth.uid()`・`anon`/`authenticated`/`service_role`・既定の権限）を作って 0001 と 0002 を流し、次を確かめた：登録（true）と2回目のログイン（false・上書き）、同じ GitHub ID の二重登録・形の違うログイン名・GitHub 以外のアイコン・空の表示名が入らないこと、`profiles` のない人を `members` に入れられないこと、`repository_role` がメンバーにだけ役割を返すこと、利用者が自分の `profiles` しか読めず書けないこと、`anon` が `repository_role` を呼べないこと、Auth の利用者を消すと `profiles` と `members` も消えること。
- 確かめていないこと：Next.js のビルドと実行、実際の Supabase Auth と GitHub でのログイン（項目名と状態コードは GoTrue のソースで確かめた）、Stripe SDK の実物の署名検証、Supabase の上での SQL（RLS・`ingest_event`・`apply_stripe_event` の動作）、`action.yml` の GitHub 上での動作、`package.json` の依存の版（分かる範囲で書いた）。`npm install` はしていないので、ロックファイルもありません（入れたら固定してコミットする）。
- `lib/*.ts` は `.ts` 拡張子つきで import しています（`node --test` のため）。Next.js のビルドがこれを通すかは未確認です。通らなければ、テストの実行方法を変えるか、バンドラー側で解決してください。

## 設計のメモ

- 秘密は環境変数からだけ。鍵（API キー）は sha256 だけ保存し、prefix で探して定数時間で比べる。照合の失敗は理由を分けず 401。
- 書き込みはサーバーのサービスロールだけ。利用者の読み取りは、利用者の JWT で PostgREST に問い合わせ、RLS（自分が members にいる組織の行だけ）でも絞る。その前に、本人（Supabase Auth）と権限（`repository_role`）をサーバー側で毎回確かめる（下の「GitHub でのログイン」）。
- イベントの保存は `ingest_event`、Stripe の反映は `apply_stripe_event` で、それぞれ1つのトランザクション（冪等キーと副作用が分かれない）。顧客に対応する組織がなければ 500 を返し、Stripe の再送に任せる。
- 外への呼び出し（Supabase）は 5 秒でタイムアウト、Stripe の SDK も 5 秒。失敗は cause つきの StoreError にし、応答は `{ error, request_id }`、同じ request_id で構造化ログ（JSON 1行、秘密なし）を stderr に出す。
- 設定（環境変数）は起動時に1度だけ検証する。欠けている・価格 ID が空や `price_xxx` のままなら、Webhook は 500 を返して Stripe に再送させる。
- events は、認証してから本文を読む。Content-Length が 2MB を超えれば 413、本文は上限つきで読む。整数は DB の integer の上限（2147483647）までで、超えれば 400（約束の schema にも `maximum` を足した）。
- 推移と allows の一覧は `audit.completed` だけを使う（`check.completed` は差分の行だけの数なので混ぜない）。
- イベントの一意性は (org_id, event_id)。リポジトリの登録も `ingest_event` のトランザクションの中。

### Stripe とプラン

- 有効と見る status は `active` と `trialing` だけ。`past_due` などは猶予を設けず oss に戻す（支払いが止まった組織に、有料の機能を出し続けないため。猶予が要るなら `PAID_STATUSES` に足す）。
- 購読ごとに最後に反映した `event.created` を持ち、それより新しいイベントのときだけ更新する（順序の入れ替わりで古い状態に戻らない）。
- 組織の plan は「team の購読が1つでも有効か」で決める。1つの購読で組織全体を上書きしない。
- Stripe API 2025-03-31（basil）以降の形に合わせ、`current_period_end` は items から読み（最も遅い日付）、すべての item の価格を見る。

## GitHub でのログイン（ユーザー登録）

登録とログインは同じボタン（「GitHub で続ける」）です。はじめての人は、ログインの途中で Torus のアカウント（`profiles` の1行）が作られます。Supabase Auth の GitHub プロバイダーを、supabase-js を使わずに fetch だけで使います（理由は `.torus/decisions.md`）。

### 流れ

1. `/login` の「GitHub で続ける」→ `GET /auth/github?next=<戻り先>`。state と PKCE の verifier を作って Cookie（`__Host-torus-oauth`、10 分）に置き、Supabase の `/auth/v1/authorize?provider=github`（`redirect_to=<APP_URL>/auth/callback?state=…`、`code_challenge`）へ送る。
2. GitHub の同意のあと、Supabase が `<APP_URL>/auth/callback?state=…&code=…` に戻す。
3. コールバックで、state を Cookie と定数時間で比べ、code を verifier と一緒に `/auth/v1/token?grant_type=pkce` でセッションに換える。GitHub の identity（`identities[].identity_data`。本人が書き換えられる `user_metadata` は使わない）から `upsert_profile` で `profiles` を作るか更新し、アクセストークンとリフレッシュトークンを Cookie に置いて戻り先へ送る。
4. 画面は、毎回 Cookie のアクセストークンを Supabase の `/auth/v1/user` で確かめる（署名・期限・ログアウト済みでないか）。期限が近ければ `GET /auth/refresh?next=…` で更新してから戻る。
5. ログアウトは `POST /auth/logout`（同じオリジンからだけ）。Supabase 側のこのセッションを終え（`scope=local`）、Cookie を消す。

どこで失敗しても、セッションの Cookie は付けずに `/login?error=…` へ戻します（`denied`・`retry`・`github_required`・`unavailable` のどれかだけを画面に出す）。戻り先（`next`）は同じオリジンのパスだけで、`/login` と `/auth/` は使いません。

### 画面と API が確かめること（既定は拒否）

- 画面（`/`・`/repos/[id]`）：ログインしていなければ `/login` へ。`/repos/[id]` は、さらに `repository_role`（その組織のメンバーか）を利用者の JWT で確かめ、メンバーでなければ 404。読み取りも利用者の JWT で行うので、RLS も効く。
- API（`GET /api/v1/repos/[id]/trend`・`allows`）：`Authorization: Bearer <Supabase のアクセストークン>` を毎回 `/auth/v1/user` で確かめる。なし・断られた（期限切れ・ログアウト済み）は 401、GitHub の利用者でなければ 403、メンバーでなければ 404、確かめられなければ 503。
  - 以前は、メンバーでない人にも RLS で空の結果を 200 で返していた。今は 404 を返す（この雛形はまだどこにも出していないので、移行の期間は設けない）。
- 本人を確かめられないとき（Supabase に届かない）は、通さない（画面は中身を出さず、API は 503）。

### Cookie と秘密

- Cookie は `__Host-torus-oauth`・`__Host-torus-access`・`__Host-torus-refresh`。どれも `HttpOnly; Secure; SameSite=Lax; Path=/`（`__Host-` なので、サブドメインから上書きされない）。`APP_URL` が `http://localhost` のときだけ、`__Host-` と `Secure` を外す。
- GitHub の Client ID と Client Secret は Supabase 側に置き、このアプリは持たない。アプリが読むのは `SUPABASE_URL`・`SUPABASE_ANON_KEY`・`SUPABASE_SERVICE_ROLE_KEY`（`upsert_profile` だけに使う）と `APP_URL`。起動時（モジュールの読み込み時）に `checkAuthEnv` でまとめて確かめ、欠けていれば 500（`not_configured`）を返し、欠けている名前だけをログに出す。
- code・state・verifier・トークンはログに出さない。ログに出すのは利用者の ID（UUID）と、決まった形の失敗の種類だけ。

### データのつなぎ方（あとでチーム・役割を足すとき）

- `profiles`（GitHub の数値の ID・ログイン名・表示名・アイコン）は `auth.users` と 1 対 1。`members.user_id` は `profiles` を参照する（GitHub で登録した人だけが組織に入れる）。
- 利用者 → `members`（組織ごとの役割）→ `organizations` → リポジトリ・API キー・購読・Stripe の顧客。
- チームを足すときは `teams(org_id)`・`team_members`・`team_repositories` を足し、`repository_role()` でチームの所属も見るようにする（リポジトリを読めるかの判断は、この関数の1か所）。役割を足すときは、`members.role` の check と `lib/repo-api.ts` の `READ_ROLES` を一緒に変える。
- まだ登録していない人を組織に招くときは、`profiles` がないので、GitHub の数値の ID で招待を持ち、登録のときに結ぶ（ログイン名は変えられ、他人に取られうるので使わない）。

### 依存の脆弱性

`next` 15.5.29、`react` / `react-dom` 19.1.10 は、React Server Components の RCE（CVE-2025-55182、Next.js 側 CVE-2025-66478）の修正後の版です。ロックファイルの作成（`npm install`）と `npm audit` は、人の作業です（この雛形では何も入れていません）。

## 人がやる設定

1. Supabase のプロジェクトを作り、`0001_init.sql` と `0002_github_users.sql` を順に流す。組織と members の作成の手順（最初の組織は手で入れる。メンバーにする人は、先に GitHub でログインして `profiles` を作っておく）を決める。
2. GitHub でのログイン：
   - GitHub の OAuth App を作り、Authorization callback URL を `https://<プロジェクト>.supabase.co/auth/v1/callback` にする。
   - Supabase の Authentication → Sign In / Providers → GitHub を有効にし、その Client ID と Client Secret を入れる（このアプリの環境変数には置かない）。
   - Authentication → URL Configuration の Site URL を `APP_URL` にする（別のホストを Site URL にするなら、Redirect URLs に `<APP_URL>/auth/callback**` を足す）。許されていない戻り先は、Supabase がエラーにせず Site URL へ戻すので、ログインが黙って終わらなくなる。
   - GitHub 以外の方法（メールなど）は切る。切らないと Supabase の利用者は作れてしまう（このアプリは GitHub の identity のない人を断るが、無駄な利用者が増える）。
   - 自前で GoTrue を動かすなら、`GOTRUE_EXTERNAL_REDIRECT_URL` 相当は設定しない（`redirect_to` より優先され、state が戻ってこない）。
3. API キーの発行：`generateApiKey()`（`dashboard/lib/api-key.ts`）で作り、`prefix` と `hash` を `api_keys` に入れ、`token` を利用者に1度だけ渡す（発行画面は未実装）。
4. Stripe：商品と価格（team）を作り、価格 ID を `STRIPE_TEAM_PRICE_IDS` に入れる。Webhook の送り先を `https://<ホスト>/api/stripe/webhook` にし、`customer.subscription.created / updated / deleted` を選び、署名の秘密を `STRIPE_WEBHOOK_SECRET` に入れる。組織の `stripe_customer_id` を、Checkout の作成時に結びつける（この雛形には Checkout がない）。
5. 環境変数：`dashboard/.env.example` の7つ（`SUPABASE_URL`・`SUPABASE_ANON_KEY`・`SUPABASE_SERVICE_ROLE_KEY`・`APP_URL`・`STRIPE_SECRET_KEY`・`STRIPE_WEBHOOK_SECRET`・`STRIPE_TEAM_PRICE_IDS`）。ホスティング側のシークレットに置く。`APP_URL` は https の origin（手元だけ `http://localhost:3000`）。
6. `dashboard/` で `npm install` してロックファイルを作り、`npm audit` を実行し、ビルドが通るか確かめる（未検証の部分の確認）。
7. GitHub：利用者側でワークフローを置き、ブランチ保護の Required status checks にジョブを入れる（`github/README.md`）。`workflow-example.yml` の `REPLACE_WITH_SHA` を実際のコミット SHA に直す。Action の置き場所（`uses:` の指す先）は、配布の形が決まってから決める。`.torus/` は CODEOWNERS で守る（`github/README.md`）。
8. GitHub App の登録（`github/APP-DESIGN.md` の権限・イベントで）。Action を先に出す方針なので後回し。
9. 公開・配布・ライセンスの扱いは、別途本人の承認が要る（この雛形では何も足していない）。
