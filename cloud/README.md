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
| `dashboard/supabase/migrations/0001_init.sql` | 表・RLS・冪等の書き込み関数 | 未検証（Supabase に流していない） |
| `dashboard/lib/*.ts` | 検証・鍵の照合・行への変換・推移の集計・Stripe→プラン・API の業務ロジック | テスト済み |
| `dashboard/app/**` | route handler（薄い）と画面（推移・torus-allow の一覧） | 未検証（型検査も実行もしていない） |

API: `POST /api/v1/events`、`POST /api/v1/license/verify`、`GET /api/v1/repos/[id]/trend`、`GET /api/v1/repos/[id]/allows`、`POST /api/stripe/webhook`。
注意：約束の `{endpoint}/v1/events` は、この雛形では `/api/v1/events` です。CLI には環境変数 `TORUS_ENDPOINT=https://<ホスト>/api`（Actions の secrets か vars）で渡す（コミットされる `.torus/cloud.json` には書かない：PR で書き換えられると、CI の `TORUS_API_KEY` が相手のホストへ届くため）。または、`next.config` の rewrite で `/v1/*` を `/api/v1/*` に向けてください。

## 何を確かめたか

- `node --test "cloud/**/*.test.ts"` で 57 件が通る（依存なし）。
  - 判定の分岐、注釈のエスケープ、イベントの検証（約束の JSON Schema の各制約）、鍵の照合、冪等（202→200）、401/402/400/503、Stripe の署名（偽の検証関数）と重複・再送、プランの変換、推移の集計、Supabase 呼び出しのタイムアウトと失敗。
- 確かめていないこと：Next.js のビルドと実行、route handler・画面の型、Stripe SDK の実物の署名検証、Supabase の SQL の実行（RLS・`ingest_event`・`apply_stripe_event`）、`action.yml` の GitHub 上での動作、`package.json` の依存の版（分かる範囲で書いた）。`npm install` はしていないので、ロックファイルもありません（入れたら固定してコミットする）。
- `lib/*.ts` は `.ts` 拡張子つきで import しています（`node --test` のため）。Next.js のビルドがこれを通すかは未確認です。通らなければ、テストの実行方法を変えるか、バンドラー側で解決してください。

## 設計のメモ

- 秘密は環境変数からだけ。鍵（API キー）は sha256 だけ保存し、prefix で探して定数時間で比べる。照合の失敗は理由を分けず 401。
- 書き込みはサーバーのサービスロールだけ。利用者の読み取りは、利用者の JWT で PostgREST に問い合わせ、RLS（自分が members にいる組織の行だけ）に任せる。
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

### 依存の脆弱性

`next` 15.5.29、`react` / `react-dom` 19.1.10 は、React Server Components の RCE（CVE-2025-55182、Next.js 側 CVE-2025-66478）の修正後の版です。ロックファイルの作成（`npm install`）と `npm audit` は、人の作業です（この雛形では何も入れていません）。

## 人がやる設定

1. Supabase のプロジェクトを作り、`0001_init.sql` を流す。サインイン（メール等）を設定し、組織と members の作成の手順（最初の組織は手で入れる）を決める。
2. API キーの発行：`generateApiKey()`（`dashboard/lib/api-key.ts`）で作り、`prefix` と `hash` を `api_keys` に入れ、`token` を利用者に1度だけ渡す（発行画面は未実装）。
3. Stripe：商品と価格（team）を作り、価格 ID を `STRIPE_TEAM_PRICE_IDS` に入れる。Webhook の送り先を `https://<ホスト>/api/stripe/webhook` にし、`customer.subscription.created / updated / deleted` を選び、署名の秘密を `STRIPE_WEBHOOK_SECRET` に入れる。組織の `stripe_customer_id` を、Checkout の作成時に結びつける（この雛形には Checkout がない）。
4. 環境変数：`dashboard/.env.example` の6つ（`SUPABASE_URL`・`SUPABASE_ANON_KEY`・`SUPABASE_SERVICE_ROLE_KEY`・`STRIPE_SECRET_KEY`・`STRIPE_WEBHOOK_SECRET`・`STRIPE_TEAM_PRICE_IDS`）。ホスティング側のシークレットに置く。
5. `dashboard/` で `npm install` してロックファイルを作り、`npm audit` を実行し、ビルドが通るか確かめる（未検証の部分の確認）。
6. GitHub：利用者側でワークフローを置き、ブランチ保護の Required status checks にジョブを入れる（`github/README.md`）。`workflow-example.yml` の `REPLACE_WITH_SHA` を実際のコミット SHA に直す。Action の置き場所（`uses:` の指す先）は、配布の形が決まってから決める。`.torus/` は CODEOWNERS で守る（`github/README.md`）。
7. GitHub App の登録（`github/APP-DESIGN.md` の権限・イベントで）。Action を先に出す方針なので後回し。
8. 公開・配布・ライセンスの扱いは、別途本人の承認が要る（この雛形では何も足していない）。
