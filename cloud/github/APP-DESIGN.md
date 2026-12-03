# GitHub App 版の設計（実装はしない）

## なぜ Action を先に出すか

- Action は利用者のリポジトリに YAML を1枚置くだけで動く。App は登録・審査・ホスティング・Webhook の受け口が要る。
- Action は検査を利用者の CI の中で行うので、ソースコードが外に出ない（約束の「ソースコードを含まない」と合う）。App は検査を自前のサーバーで動かすなら、コードを預かることになる。
- 先に Action でマージを止める価値を確かめ、利用者が増えて「YAML を配るのが面倒」「組織全体に一括で入れたい」となってから App にする。

## App が加える価値

組織単位の一括導入、YAML なしの導入、PR へのコメント（指摘の要約）、ダッシュボードとの紐づけ（リポジトリの自動登録）。

## 必要な権限（最小）

| 権限 | 水準 | 理由 |
|---|---|---|
| Checks | Read & write | Check Run を作り、結果と注釈を付ける |
| Pull requests | Read & write | 要約コメントを付ける（Check Run だけでよいなら Read） |
| Contents | Read | 差分の取得（検査をサーバーで行う場合のみ。CI で検査するなら不要） |
| Metadata | Read | 必須（自動で付く） |

## 受けるイベント

- `pull_request`（opened / synchronize / reopened）：検査の起点
- `check_suite`（rerequested）、`check_run`（rerequested）：再実行ボタン
- `installation` / `installation_repositories`：導入・削除でリポジトリを登録・無効化
- Webhook は `X-Hub-Signature-256` を、生の body と App の Webhook 秘密で検証する。

## 流れ（Check Runs API）

1. `pull_request` を受け、署名を検証し、イベントの ID で冪等にする
2. インストールのトークンを App の秘密鍵（JWT）から発行する（有効1時間、使い捨て）
3. `POST /repos/{o}/{r}/check-runs` で `status: in_progress` の Check Run を作る（`head_sha` はイベントの値）
4. 検査を得る。方式は2つ
   - 推奨：利用者の CI（Action）が検査し、結果の JSON を Torus Cloud に送る。App は Check Run の結論だけを書く
   - 代替：App がサーバーで取得して検査する（コードを預かるので既定にしない）
5. `PATCH /repos/{o}/{r}/check-runs/{id}` で `conclusion: success | failure`、`output.summary`、`output.annotations`（1回50件まで。超えたら複数回に分ける）を書く
6. 失敗と検査不能（errors）は、Action と同じく `failure` にする（`neutral` にしない）
7. ブランチ保護の Required status checks に、この Check Run の名前を入れて止める

## 未決めのこと

- 検査の実行場所（上の4）の最終決定
- 秘密鍵の保管（KMS などのシークレット管理。環境変数に直接置かない）
- レート制限と、大きな PR の注釈の取捨選択
