# Torus Code の GitHub Action（PR でマージを止める）

PR の差分に `torus check` をかけ、次のどれかがあればジョブを失敗させます。

1. 必須（blocking）の指摘がある（`fail-on: blocking`。`any` なら指摘が1件でもあれば）
2. 検査を最後まで実行できなかった（`errors`。違反がないことが確かめられていないので通さない）
3. 理由のない `torus-allow` がある（`invalidAllows`）

結果は、ジョブの要約（`$GITHUB_STEP_SUMMARY`）と、指摘ごとの `::error file=…,line=…::` 注釈（PR の差分に表示）に出ます。

## なぜ `--changed` ではなく `--diff <base SHA>` か

`--changed` は HEAD との差分、つまりコミットしていない変更です。CI では作業ツリーがきれいなので、ほぼ空になり、何も検査せずに通ってしまいます。PR では「base から PR の先頭までに変わった行」を見たいので、`--diff <PR の base の SHA>` を使います。base までの履歴が要るので、`actions/checkout` は `fetch-depth: 0` にします。

## 使い方

`workflow-example.yml` を `.github/workflows/torus.yml` に置きます（`permissions` は `contents: read` だけ）。torus-code は npm に出していないため、Action が `kogatec/torus-code` を `torus-ref` でチェックアウトし、`npm ci` して `node src/cli.ts` で動かします（Node 24 以上）。torus-code のリポジトリが非公開なら、読み取り専用のトークンを `torus-token` に渡します。

## 検査の設定は base から読む（PR で外せない）

`.torus/`（profile.yaml と packs）を PR 側の木から読むと、PR に `exclude_paths: ["**"]` を足すだけで必須の指摘が消えます。そこで Action は、`git archive "$BASE_SHA" .torus` で base の `.torus` を取り出し、`--project "$GITHUB_WORKSPACE" --torus-dir <取り出した場所>/.torus` で検査します。

- base に `.torus/profile.yaml` がなければ（初めて入れる PR）、PR 側の設定を使い、その旨を1行出します。
- PR が `.torus/` を変えていれば、「方針の変更はマージ後に効く」という warning の注釈が出ます。
- `.torus/` は CODEOWNERS で守ってください（例：`/.torus/ @your-org/policy-owners`）。方針の変更に、持ち主のレビューが要るようになります。ブランチ保護で「コードオーナーのレビューを必須」にします。

## 入力

`mode`（`gate` 既定 / `audit`）、`base-sha`、`torus-ref`、`torus-repository`、`torus-token`、`fail-on`、`lang`（`en` 既定）、`report`（`true` で check に `--report`）、`api-key`（`TORUS_API_KEY` として CLI に渡る）、`endpoint`（`TORUS_ENDPOINT` として CLI に渡る。例 `https://<ホスト>/api`。Actions の secrets か vars に置き、コミットするファイルには書かない）、`node-version`。`audit` は既定ブランチへの push で `torus audit` を回し、`audit.completed` を送ります（例は `workflow-example.yml`）。秘密は入力経由で渡し、`run` には埋め込みません。

## マージを止める（人がやる設定）

ジョブが失敗しても、それだけではマージは止まりません。ブランチ保護で必須にします。

1. リポジトリの Settings → Branches（または Rules → Rulesets）で、`main` の保護を作る
2. 「Require status checks to pass before merging」を有効にする
3. 一覧にこのジョブの名前（例では `torus`）を追加する（一度ワークフローが走らないと候補に出ない）
4. 「Do not allow bypassing the above settings」も有効にすると、管理者も通れなくなる

## 検証したこと

`gate.ts` は依存なしで、`node --test "cloud/github/test/*.test.ts"` で確かめています（入口 `gate-main.ts` は、空白入りのパスとシンボリックリンク経由でも失敗を返すことを子プロセスで確認）。`action.yml` と `workflow-example.yml` は、yaml パッケージで strict に読み、inputs・steps の形・SHA 固定・`run` に式を埋め込まないことを確かめています。GitHub 上での実際の動作は未検証です。
