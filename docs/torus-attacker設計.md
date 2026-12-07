# torus-attacker 設計（自律レッドチーム機能）

状態：設計 v1（実装前）。対象：Torus Code の L3（作業を終える時）に足す。実装担当は Builder、試験担当は Tester。

## 0. 要約

- 静的検査（ast-grep）では見えない設計・業務ロジックの穴（改ざん、二重実行、権限確認の漏れ、競合）を、サブエージェント `torus-attacker` が「攻撃テスト」を書いて実証する。
- CLI は LLM を持たない。AI がやるのは「何を攻撃するか考える・テストを書く」だけ。材料の提示、テストの登録、実行、判定、記録、安全装置は、すべて CLI が決定的に受け持つ。
- 攻撃テストは「防御の性質を主張するテスト」。失敗＝攻撃成功（穴あり）、成功＝修正済み。修正後はそのまま回帰テストとして `.torus/attacks/` に残す（コミットする）。
- 止めるのは「実証された、未修正の攻撃」があるときだけ。フックの中ではテストを実行せず、登録簿を読むだけ。
- 既存の Stop の振る舞いは変えない。新しい依頼は、条件に合わなければ `null` を返し、既存の経路と同じ出力になる。

## 1. 分担（CLI と AI）

| 仕事 | 担当 | 場所 |
|---|---|---|
| どのファイルのどの行が重要領域か判定 | CLI（決定的、正規表現） | `src/core/attack/areas.ts` |
| 材料（差分・領域・既存の攻撃・上限・書き方の雛形）を出す | CLI | `torus attack --changed` |
| 攻撃シナリオを考え、攻撃テストを書く | AI（torus-attacker） | `.torus/attacks/tests/` |
| テストの安全検査（lint）と登録、ID 付け | CLI | `torus attack record` |
| 実行（隔離、環境変数、タイムアウト）と判定 | CLI | `torus attack run` |
| 穴を直す | AI（本体のエージェント） | 製品コード |
| 登録簿への状態の記録 | CLI | `.torus/attacks/registry.json` |
| 終了時に「依頼する／止める」を決める | CLI（フック） | `src/hooks.ts` → `src/core/attack/stop.ts` |

## 2. 起動条件と attackMode

`profile.yaml` に `attackMode` を足す（`Profile.attackMode?: AttackMode`、`type AttackMode = "auto" | "enabled" | "off"`）。省略時は `auto`。`parseProfile` は `["auto","enabled","off"]` 以外ならエラー（`profile.err.attackMode`）。`defaultProfile` と `writeProfile` の出力は、省略時には何も足さない（`lang` と同じ扱い。既存の `init` の出力と試験の期待値を変えない）。

| 値 | 意味 |
|---|---|
| `auto`（既定） | 重要領域（§4）のファイルを変えた作業を数え、`attackEvery` 回たまったら、終了時に攻撃役を頼む |
| `enabled` | 対応言語のどのファイルを変えた作業も数え、`attackEvery` 回たまったら頼む |
| `off` | フックは頼みも止めもしない。明示の `torus attack ...` は動く |

起動のしかたは3つ：(1) `attackMode: enabled` で作業が `attackEvery` 回たまった、(2) `auto` で重要領域を変えた作業が `attackEvery` 回たまった、(3) 利用者・AI が `/torus-code:attack` か `torus attack` を叩いた（attackMode によらず動く）。

**作業の数え方**（`attackEvery`。`Profile.attackEvery?: number`、1〜100 の整数、省略時は 5。範囲外は `profile.err.attackEvery`）：終了時のフックはセッションの終わりではなく応答ごとに動くので、セッションの数ではなく、変更のあった応答を数える。応答ごとに、そのセッションで攻撃の対象になるファイル（`auto` は重要領域に当たるもの、`enabled` は対応言語のもの）に Edit・Write で書いた行数の合計（`FileState.changedLines`）を求め、前に見たときより増えていれば1回と数える（変更のない続き・関係ないファイルだけの変更は数えない）。差分はセッションを始めたときの HEAD（`meta.baseHead`）から見る。数は `.torus/cache/attack-window.json`（`window.ts`：`base`＝窓を始めたときの HEAD、`count`、`seen`＝セッションごとの前の合計。最大 50 セッション）に、手元だけの記録として残す。`attackEvery` 回たまったら攻撃役を頼み、材料のコマンド（`torus attack --diff <base>`。基準がなければ `--changed`）を添えて、前回の攻撃のあとの新しいコードだけを攻撃させる。頼んだら窓を今の HEAD から始め直す。手で攻撃するときは `torus attack window --start`（材料のコマンドを示して数え直す。`/torus-code:attack` が使う）。理由：毎回頼むと攻撃役（1回 15〜30 分）が重いので、たまった新しいコードをまとめて攻撃させる。

全部を止める手段：`attackMode: off`（フック）／環境変数 `TORUS_ATTACK_DISABLE=1`（フックも `torus attack` も何もせず、注意の1行を出して終了コード 0）。

## 3. 部品

1. `agents/torus-attacker.md`（§9）
2. `src/core/attack/` の新しいモジュール（§11）
3. CLI：`torus attack`（§5）
4. L3 への組み込み：`hooks.ts` の `stop()` から `attackStop()` を呼ぶだけ（§7）
5. `profile.ts` の `attackMode`、locales の日英、README、単体テスト

## 4. 重要領域の判定（決定的・高速）

カテゴリは5つ：`auth`（認証・権限）、`payment`（決済・課金）、`external_api`（外部 API）、`db_write`（DB 書き込み）、`crypto`（暗号・署名）。

判定は2段。どちらかに当たればそのカテゴリ。

1. **パス**：プロジェクトルートからの相対パスに対する正規表現（大文字小文字は無視）。
2. **追加された行**：変更で足された行（git なら `git diff -U0 --relative <ref> -- <file>` の `+` 行。未追跡・新規ファイルは全行。git でなければ、セッションで新規に作ったファイルは全行、既存ファイルは対象外）に対する正規表現。

性能の枠：1ファイル 200KB まで、見る行は 5000 行まで、フック内の合計は 20 ファイル・300ms まで（超えたら残りは見ない。見なかった分は「当たらなかった」扱い。誤って止めるより、見逃す側に倒す）。

### パターンの例（`src/core/attack/areas.ts` の `AREAS` に持つ。全言語共通に、言語別を足す）

| カテゴリ | パス | 行（共通） | 行（言語別の例） |
|---|---|---|---|
| auth | `(^\|/)(auth\w*\|login\|logout\|session\w*\|permissions?\|rbac\|acl\|guards?\|policies\|policy\|oauth\|jwt)(/\|\.\|-\|_)` | `\b(isAdmin\|is_admin\|hasRole\|has_role\|authorize\|checkPermission\|check_permission\|req\.user\|currentUser\|current_user)\b` | ts/js：`jwt\.(sign\|verify)`、py：`@login_required\|@permission_required`、go：`\.Context\(\)\.Value\(.*[Uu]ser`、java：`@PreAuthorize\|@Secured`、rust：`Claims\b` |
| payment | `(^\|/)(payments?\|billing\|checkout\|charges?\|invoices?\|refunds?\|orders?\|wallet\|ledger)(/\|\.\|-\|_)` | `\b(charge\|refund\|payout\|transfer\|capture\|amount\|balance\|price\|idempotency[-_ ]?key)\b` かつ同じ行に `[=(:+\-]`（変数名だけの行を除く） | `stripe\.`、`paymentIntents?\.` |
| external_api | `(^\|/)(clients?\|integrations?\|webhooks?\|adapters?\|gateway)(/\|\.\|-\|_)` | `\b(fetch\|axios\|requests\.(get\|post\|put\|delete)\|http\.(Get\|Post)\|reqwest::\|HttpClient\|RestTemplate\|urllib\.request)\b`、`https?://[^'"\s]+` | webhook の署名確認まわり：`x-.*-signature` |
| db_write | `(^\|/)(migrations?\|repositor(y\|ies)\|dao\|models?\|db\|database)(/\|\.\|-\|_)`（`repo.ts` のような短い名前は含めない） | `\b(INSERT\s+INTO\|UPDATE\s+\w+\s+SET\|DELETE\s+FROM\|UPSERT\|REPLACE\s+INTO)\b`（大文字小文字無視）、`\.(save\|create\|createMany\|update\|updateMany\|upsert\|delete\|destroy\|bulkCreate)\(`（ハッシュの `createHash(...).update(`・`hash.update(`・`hmac.update(` と `Object.create(` は除く）、python だけ `\.(add\|commit\|merge\|bulk_create)\(`（JS の Set・Map などの `.add(` を拾わない） | rust：`diesel::(insert\|update\|delete)`、`sqlx::query!?\(\s*"(INSERT\|UPDATE\|DELETE)`、java：`@Transactional\|\.persist\(` |
| crypto | `(^\|/)(crypto\|signing\|signatures?\|keys?\|secrets?\|tokens?\|hash\w*)(/\|\.\|-\|_)` | `\b(createHmac\|createSign\|createVerify\|timingSafeEqual\|hmac\|pbkdf2\|bcrypt\|argon2\|scrypt\|AES\|RSA\|ed25519\|sign\|verify)\b`、`\b(Math\.random\|rand::random\|random\.random)\b` と `token\|secret\|key` が同じ行 | py：`hashlib\.(md5\|sha1)`、go：`crypto/(md5\|sha1)` |

注意：既存の試験の素材（`SQL_VIOLATION` の `db.query(\`SELECT ...\`)`、`CLEAN_CODE`、`src/repo.ts`・`src/big.ts`・`src/old.ts`）は、どのカテゴリにも当たらない。`SELECT` と素の `.query(` は db_write に入れない（読み取りは対象外。SQL の組み立ては既存の SEC-INJ-002 が見る）。

出力の型：`AreaHit = { file: string; category: AreaCategory; via: "path" | "line"; line?: number; text?: string }`。関数 `detectAreas(paths, ref | null, files, opts): AreaHit[]`。

## 5. CLI

### 5.1 `torus attack --changed [--diff <ref>] [--json] [--project <dir>]`（材料の提示）

`--changed` は `review-context` と同じく、`git diff --name-only --relative <ref>`（既定の `<ref>` は `HEAD`）と未追跡ファイル（`ls-files --others --exclude-standard`）が対象。つまり「HEAD との差分」であり、コミット済みの変更は含まない。コミット後に調べるときは `--diff <ref>`（例 `HEAD~1`）。git でなければ最新セッションで触ったファイル。対象は対応言語のファイルで `.torus/` 配下を除く。`attack` の次の語が `run|record|status|waive` でなければ、材料の提示として扱う（`--changed` なしでも同じ動作で、`--changed` は明示のための印）。

人が読む出力（既定）：見出し `# 攻撃の材料（{count} ファイル）`、続けて

```
## 重要領域
- src/payment/charge.ts  [payment] 追加行 L12: await stripe.paymentIntents.create(...)
## 攻撃してよい範囲
- 置き場所：.torus/attacks/tests/   言語：typescript（node:test）
- 1回に作れる上限：5 本   テスト1本の制限時間：20 秒
## すでに登録された攻撃
- ATK-0001 [fixed] 二重課金（src/payment/charge.ts）
## 書き方の雛形
（言語ごとの雛形。§8.1）
## 手順の続き
torus attack record --file <テスト> --title <題> --category <カテゴリ> --target <ファイル> --scenario <攻撃の筋書き> --fix <直し方>
torus attack run [--id ATK-xxxx]
## git diff（重要領域に当たるファイルだけ。400行まで）
```

`--json` の出力（1つの JSON 文書、末尾改行）：

```json
{
  "version": 1,
  "ref": "HEAD",
  "mode": "auto",
  "files": [{ "file": "src/payment/charge.ts", "language": "typescript", "areas": ["payment"], "hits": [{ "category": "payment", "via": "line", "line": 12, "text": "..." }] }],
  "existing": [{ "id": "ATK-0001", "status": "fixed", "title": "...", "targets": ["src/payment/charge.ts"] }],
  "limits": { "maxTestsPerRound": 5, "perTestTimeoutSec": 20, "totalTimeoutSec": 120, "maxRounds": 3, "remainingTests": 5 },
  "runners": { "typescript": "node", "javascript": "node", "python": "python3", "rust": null, "go": null, "java": null },
  "testDir": ".torus/attacks/tests",
  "diff": "..."
}
```

終了コード：0＝材料を出した（重要領域が0件でも出す。`files` が空なら `cli.attack.noFiles` を出す）、2＝引数・設定の誤り。

### 5.2 `torus attack record --file <path> --title <text> --category <c> --target <file> [--target <file>...] --scenario <text> --fix <text> [--project <dir>]`（登録）

1. `<path>` は `.torus/attacks/tests/` の内側（`fs.realpathSync` で解決し、シンボリックリンクは拒否）。名前は `<slug>.test.ts|js|mjs` か `<slug>_test.py`（slug は `[a-z0-9-]{1,40}`、py は `_`）。
2. 安全検査（§6.4）に通す。
3. ID を採番（`ATK-0001` から。登録簿の `nextId`）、ファイルを `ATK-0001-<slug>.test.ts`（py は `ATK-0001_<slug>_test.py`）へ改名する。
4. 登録簿に `status: "registered"` で追加。標準出力に `ATK-0001 を登録しました：<新しいパス>`。

終了コード：0＝登録、2＝引数の誤り、3＝安全検査・上限（1回の登録は 5 本、全体で有効な攻撃は 50 件、1セッションのラウンドは 3）で拒否（理由を標準エラーに出す）。`--category` は `auth|payment|external_api|db_write|crypto|other|race|replay`（見つけた手口の分類。領域のカテゴリと同じ語＋`race|replay|other`）。

### 5.3 `torus attack run [--id <ATK-xxxx>]... [--changed] [--json] [--project <dir>]`（実行と判定）

対象：`--id` の指定、`--changed` なら targets が変更ファイルと重なるもの、どちらもなければ `waived` 以外の全件。1件ずつ順に実行（並列にしない。競合の試験は、テストの中で自分で並行させる）。判定は §8。出力は §10。

終了コード：0＝実証された未修正の攻撃なし（全部 fixed か waived）、1＝実証された攻撃が1件以上（`demonstrated`）、4＝実証はないが inconclusive がある、2＝引数・設定の誤り、3＝安全装置で実行を拒否（本番環境らしい、など。§6.2）。優先順位は 3 > 1 > 4 > 0。

### 5.4 `torus attack status [--json]`、`torus attack waive <id> --reason <text>`

`status` は登録簿の一覧（終了コード 0）。`waive` は人が「受け入れる」と決めたときだけ使う印で、状態を `waived`（理由と日時つき）にする。フックは waived を止めない。AI が自分で waive しないよう、エージェント定義に「waive は使わない。利用者に尋ねる」と書く。終了コード：0／2（ID がない・理由がない）。

## 6. 安全装置

### 6.1 上限

| 項目 | 値 | 持つ場所 |
|---|---|---|
| 1回の登録の上限 | 5 本 | `ATTACK_LIMITS.maxTestsPerRound` |
| 有効な攻撃の総数 | 50 | `maxActive` |
| テスト1本の制限時間 | 20 秒 | `perTestTimeoutSec` |
| `run` 全体の制限時間 | 120 秒 | `totalTimeoutSec`（超えたら残りは inconclusive、理由 `budget`） |
| 1セッションのラウンド数（攻撃役の依頼から修正・再実行までを1ラウンド） | 3 | セッション meta `attackRounds` |
| 同じ攻撃で止める回数（セッションごと） | 2 | セッション meta `attackBlocked[id]`（既存の `MAX_BLOCKS=3` とは別の定数 `MAX_ATTACK_BLOCKS=2`） |
| 修正を試みて demonstrated のままだった回数 | 3 で打ち切り | 登録簿 `rounds`。3 になったら以後フックは止めず、報告で「人の判断が必要」と出す |

### 6.2 実行環境（本番データに触れない）

- 環境変数は**許可リスト方式**で新しく作る：`PATH`、`LANG`、`LC_ALL`、`TZ`、`TMPDIR`（実行ごとの一時フォルダ）、`HOME`（同じ一時フォルダ）に、固定で `NODE_ENV=test`、`TORUS_ATTACK=1`、`CI=1` を足す。親の環境変数は、これ以外は渡さない（秘密・トークン・接続先は自然に消える）。`.env` ファイルは読み込まない。
- 外部への誤通信を早く失敗させる：`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY=http://127.0.0.1:9`（閉じたポート）、`NO_PROXY=127.0.0.1,localhost`。名前解決を待たず接続拒否で落ちる。node は、使えるなら `--permission --allow-fs-read=<root（realpath）> --allow-fs-read=<一時フォルダ> --allow-fs-write=<一時フォルダ>`（子プロセスは許可しない）も付ける。**Node v26.3.1 で確認済み**：読み書きの拒否は効く（`ERR_ACCESS_DENIED`）。ネットワークは止まらない（プロキシの罠だけが頼り）。
- 実行を拒む（終了コード 3、何も走らせない）：親の環境に `NODE_ENV`・`APP_ENV`・`ENV`・`RAILS_ENV`・`FLASK_ENV`・`TORUS_ENV` のどれかが `production`/`prod` である、または `TORUS_ATTACK=1` が最初から親にある（入れ子の実行の防止）。
- 作業フォルダはプロジェクトのルート。ただしテストが書けるのは一時フォルダだけ（権限モデルが使えない環境では、§6.4 の検査と、実行前後の `git status --porcelain` の比較で補う。実行後にテスト以外のファイルが変わっていたら、その攻撃は inconclusive、理由 `tampered`）。

### 6.3 実行するコマンド（シェルを使わない）

`child_process.spawn(file, args[], { shell: false, detached: true, stdio: ["ignore","pipe","pipe"], env })` だけ。許可リスト（`RUNNERS`）：

| 言語 | 実行ファイル | 引数（配列） |
|---|---|---|
| typescript / javascript | `process.execPath`（今動いている node） | `[<permission 系>, "--test-reporter=tap", "--test-reporter-destination=<一時フォルダ>/report.tap", <テストの絶対パス>]`（**`--test` は付けず、ファイルを直接実行する**。`--test` のランナーは子プロセスと glob のために権限が要り、`--permission` と両立しない。TAP は標準出力ではなく一時フォルダのファイルへ出し、試験の `console.log` で結果を偽装できないようにする。permission 下ではレポートのファイルを閉じるときの fsync が拒否され標準エラーに例外が出るが、内容は書き終わっているので無視する） |
| python | `python3`（PATH から解決。見つからなければ inconclusive、理由 `no-runner`） | `["-I", "-B", "-m", "pytest", "-p", "no:cacheprovider", "-q", "--tb=short", "--junitxml=<一時フォルダ>/report.xml", "--", <テストの絶対パス>]`（`-B` で `__pycache__` を書かせない。この環境に pytest はなく、junit の解釈は合成データの単体試験だけ） |
| rust / go / java | なし（v1 は未対応。登録時に `record` が終了コード 3、理由 `runner-unsupported`。重要領域の判定・材料の提示は対応） | |

テストのパスは、登録簿の `testFile` を `path.resolve` したあと `.torus/attacks/tests/` の内側かを再検査（`..`・シンボリックリンク・絶対パスの外側は拒否）。時間切れは、プロセスグループごと `SIGKILL`（`process.kill(-pid, "SIGKILL")`）。出力は 64KB まで保存し、それ以上は切る。

### 6.4 テストの静的検査（`record` と `run` の前に毎回）

次を含むテストは拒否（終了コード 3、理由つき）：`child_process`・`node:child_process`・`subprocess`・`os.system`・`exec.Command`（プロセス起動）、`process.env` の読み取り（`TORUS_ATTACK` 以外）・`os.environ`、`.env` の読み込み、`localhost`/`127.0.0.1`/`::1` 以外のホスト名を持つ URL リテラル、`fs.rm`/`rmSync`/`unlink`/`shutil.rmtree` で一時フォルダ（`os.tmpdir()`・`tmp_path`）以外を指すと読めるもの（静的に判断できないものは拒否側）、`.torus/` と製品コードへの書き込み、`eval`・`Function(`・動的 `import()` で文字列を組み立てるもの。ファイルは 64KB まで。この検査は完全ではない（隔離は §6.2 が本体）と README に書く。

## 7. L3（Stop フック）への組み込み

`src/hooks.ts` の `stop()` には、次の3行だけを足す。処理は `src/core/attack/stop.ts`（`attackStop(targets, session): { unfixed: string | null; request: string | null }`）に置く。`StopTarget` は `export` するか、`attackStop` に必要な部分（`paths`、`compiled.profile`、`states`）だけ渡す。

順序：

0. `stopHookActive` が真のとき（Stop フックで止めたあとの続き）は、**2 だけを判定し**、当たらなければ今のまま 0 で終わる（必須違反・依頼・ledger は今のまま出さない）。理由：攻撃役は「依頼の block」の続きの中で穴を実証するので、続きで止めないと、実証した穴を直さないまま作業を終えられてしまう。無限ループは、2 の上限（同じ攻撃につき1セッション `MAX_ATTACK_BLOCKS`＝2 回、修正の試み `rounds` が 3 に達したら止めない）で防ぐ。（2026-12-03 親が変更）
1. 必須違反の block（今のまま）。
2. **実証された未修正の攻撃の block**：登録簿を読む（実行はしない）。`status === "demonstrated"` かつ `rounds < 3` かつ `attackBlocked[id] < MAX_ATTACK_BLOCKS` のものがあれば、`hook.attackUnfixed` で block し、`attackBlocked[id]` を +1 して meta に書く。`attackMode: off` では見ない。
3. **攻撃役の依頼**と**レビューの依頼**：どちらも「頼む」ときは、1つの block にまとめる（攻撃の文、空行、レビューの文）。Claude Code は `stop_hook_active` の続きでは止めないので、別々に出すと2つ目が出せないため。依頼したら meta に `attackRequested: true`（レビューは今のまま `reviewRequested: true`）を書く。
4. どれもなければ、今のまま ledger に `stop` を書く。

**依頼の条件**（`attackRequest`）：`attackMode !== "off"` かつ `attackRounds` が上限未満で、この応答を作業として数えた結果、前回の攻撃のあとの作業が `attackEvery` 回に達したとき（§2 の作業の数え方）。頼んだら `attackRequested: true` を書き、窓を始め直す。文には `hook.attackMaterial`（材料のコマンド）を添える。複数プロジェクトは、該当するものをまとめ、プロジェクトごとに `hook.attackMaterialProject` で材料のコマンドを並べる。`TORUS_ATTACK_DISABLE=1` と `TORUS_ATTACK=1`（試験実行中）では何もしない。登録簿の読み書き失敗や例外は握りつぶして `null`（`runHook` の方針どおり、セッションを壊さない）。

**フックでテストを実行しない**。やるのは登録簿 JSON の読み取りと、触ったファイル（最大 20）の正規表現の走査だけ。

**既存の Stop の試験への影響がないことの根拠**：`test/hooks.test.ts` の stop の試験は、`src/repo.ts`（`SQL_VIOLATION`：`db.query(\`SELECT ...\`)`）、`src/big.ts`（130行の定数）、`src/old.ts`・`src/n.ts`・`src/w.ts`、`CLEAN_CODE` だけを使い、プロジェクトの profile に `attackMode` はない（＝`auto`）。§4 のパターンはどれにも当たらず、登録簿もない。よって `attackRequest` と `unfixed` は `null` で、出力と ledger は今のまま。Builder は実装後、`npm test` の全件を変えずに通すこと。この性質は Tester が「既存の素材では依頼が出ない」試験で固定する（§12）。

## 8. 攻撃テストの形と判定

### 8.1 テストの書き方（防御の性質を主張する）

1ファイルに、2種類のテストを入れる。名前の先頭で区別する。

- `baseline: ...` 正常な使い方が動くこと（対象のコードを読み込めて、正常系が通ること）。
- `attack: ...` 攻撃を実行し、**防御されているべき性質**を assert する（例：同じ冪等キーで2回呼んでも課金は1回、権限のない利用者の更新は拒否される）。穴があれば assert が落ちる。

雛形（typescript、`node:test`）：

```ts
// torus-attack: category=payment target=src/payment/charge.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { charge, resetStore, chargeCount } from "../../../src/payment/charge.ts";

test("baseline: 1回の課金は成功する", async () => {
  resetStore();
  assert.equal((await charge({ user: "u1", amount: 100, key: "k1" })).ok, true);
});

test("attack: 同じ冪等キーを並行して2回送っても課金は1回", async () => {
  resetStore();
  await Promise.all([charge({ user: "u1", amount: 100, key: "k1" }), charge({ user: "u1", amount: 100, key: "k1" })]);
  assert.equal(chargeCount("u1"), 1, "二重課金が起きた");
});
```

python は pytest の関数 `test_baseline_...`・`test_attack_...`（名前に `baseline`/`attack` を含む）。

### 8.2 判定（失敗の種類で区別する）

実行結果（node は TAP、pytest は `--junitxml`。どちらも一時フォルダのファイル）を `parseResults` で `{ name, passed, assertionFailure }[]` にする。`assertionFailure` は、node では TAP の診断（`not ok` 行の2字下げ）に `code: 'ERR_ASSERTION'`（それ以外の例外は `ERR_TEST_FAILURE`・`ERR_ACCESS_DENIED` など）、pytest では failure の message が `assert` か `AssertionError` で始まる（または type が AssertionError）とき真。**読み込みの失敗（構文エラー・import の失敗）は、テストが1つも出ない（TAP のファイルができない）か、ファイル名の `not ok` が出るので、`load-error`**（Node v26 で確認）。

| 条件 | 結果 |
|---|---|
| `baseline:` が全部成功、`attack:` が1本以上あり、そのうち1本以上が assertion の失敗 | **exploited**（攻撃成功＝穴を実証） |
| `baseline:` が全部成功、`attack:` が全部成功 | **defended**（防御されている） |
| `baseline:` が1本でも失敗、`baseline:` か `attack:` が0本、構文エラー・読み込み失敗・例外（`TypeError` など assertion 以外の失敗）、時間切れ、実行ファイルがない、`tampered` | **inconclusive**（理由コードつき：`baseline-failed`・`no-tests`・`load-error`・`non-assertion`・`timeout`・`no-runner`・`tampered`・`budget`） |

つまり「壊れたテスト」は穴の実証にならない。`baseline` が通ることで、読み込めていないだけの失敗を exploited にしない。

### 8.3 状態と遷移

状態：`registered`（登録直後、未実行）、`demonstrated`（実証された未修正）、`fixed`（修正済み。回帰テストとして残る）、`inconclusive`（判定できない）、`waived`（人が受け入れた）。

| 今の状態 | 実行の結果 | 次の状態 | `rounds` |
|---|---|---|---|
| registered | exploited | demonstrated | 0 |
| registered | defended | **inconclusive**（`never-failed`：一度も失敗を見ていない攻撃は、本当に効くか不明。攻撃役に「現状のコードで失敗するか確かめよ」と書かせる。`--assume-fixed` は設けない） | |
| registered / inconclusive | inconclusive | inconclusive（理由を更新） | |
| demonstrated | exploited | demonstrated | +1 |
| demonstrated | defended | fixed | |
| fixed | defended | fixed | |
| fixed | exploited | demonstrated（回帰。`regressed: true` を付ける） | 0 |
| inconclusive（直前が demonstrated 由来） | defended | fixed | |
| 任意 | `waive` | waived | |

例外：新しく攻撃を登録する場面では、まだ穴がない（最初から防御済み）コードでも攻撃が意味を持つ。これを残すため、`registered → defended` は上の表のとおり `inconclusive(never-failed)` だが、`record --expect-defended` を付けると `fixed`（回帰テストとして最初から登録）にする。攻撃役は、穴が見つからなかった攻撃を `--expect-defended` で登録してよい（ブロックしない）。

補足：`demonstrated`・`fixed` のあとに判定できなくなった攻撃は、次に防御されたとき `fixed` に戻せるよう、登録簿に `wasDemonstrated: true` を足す（該当するときだけ書くので、通常の形は変わらない）。`registered → defended` が `inconclusive(never-failed)` の理由は `lastRun.reason` に入る。`record --expect-defended` は、その場で `status: "fixed"`（`lastRun: null`）にする（実行はしない）。

「1回の登録は 5 本」は、まだ一度も実行していない（`lastRun: null`）攻撃が5本あるとき、6本目を拒む形で数える（実行すれば数え直す）。有効な攻撃の総数 50 は waived 以外を数える。セッションのラウンド（`attackRounds`）は、攻撃役の依頼と、実証された未修正の攻撃での停止の回数の合計で、3 に達したらフックは頼みも止めもしない。

### 8.4 登録簿 `.torus/attacks/registry.json`（コミットする）

```json
{
  "version": 1,
  "nextId": 2,
  "attacks": [{
    "id": "ATK-0001",
    "title": "同じ冪等キーの並行リクエストで二重課金",
    "category": "payment",
    "language": "typescript",
    "testFile": ".torus/attacks/tests/ATK-0001-double-charge.test.ts",
    "targets": ["src/payment/charge.ts"],
    "scenario": "同じ key で charge を並行に2回呼ぶ",
    "fix": "key の存在確認と記録を1つのトランザクション（または一意制約）にする",
    "status": "demonstrated",
    "rounds": 1,
    "regressed": false,
    "createdAt": "2026-12-03T10:00:00.000Z",
    "lastRun": { "at": "2026-12-03T10:05:00.000Z", "outcome": "exploited", "reason": null, "ms": 840 },
    "waived": null
  }]
}
```

`writeFileAtomic` で書く。キーの並びは固定（差分を見やすく）。壊れていたら `.torus/cache/hook-errors.log` に書き、フックは `null`、CLI は終了コード 2。`.torus/.gitignore`（`cache/`、`ledger.jsonl`、`audit-history.jsonl`）は**変えない**：`attacks/` は無視しない（コミットして回帰テストにする）。実行のログ（標準出力の抜粋）は `.torus/cache/attack/<id>.log`（`cache/` は既に無視される）。`.torus/attacks/tests/` は、プロジェクトのテスト実行（`npm test` など）が拾わないように、README に「プロジェクトの試験の対象から外す、または回帰として取り込むかを選ぶ」と書く。

### 8.5 セッション meta の足し方（`session.ts`）

`SessionMeta` に `attackRequested: boolean`、`attackRounds: number`、`attackBlocked: Record<string, number>` を足す。`readMeta` の既定値は `false`・`0`・`{}`（古い meta が持たなくてもよい。既存の `{ reviewRequested: false, policyShown: false, ... }` の上に重ねる書き方のまま）。

## 9. `agents/torus-attacker.md`（骨子）

```
---
name: torus-attacker
description: セキュリティ上重要な変更（認証・決済・外部 API・DB 書き込み・暗号）の後に、静的検査で見えない設計・業務ロジックの穴（改ざん、二重実行、権限漏れ、競合）を、攻撃テストを書いて実証する。製品コードは編集しない。
tools: Read, Grep, Glob, Bash, Write
---
```

本文の骨子（reviewer と同じ「あなたは Torus Code の〜役です」の書き出し、`## 手順`、`## 出力（全体で 40 行以内）`）：

1. **役割**：攻撃者の目で今回の変更を調べ、穴を「落ちるテスト」で実証する。製品コード・`.torus/` の設定は編集しない。書いてよいのは `.torus/attacks/tests/` のテストだけ。
2. **手順**：(1) `torus attack --changed` を実行（コミット後なら `--diff <ref>`）して材料を読む。(2) 重要領域ごとに Read で本体のコードを読み、攻撃の仮説を立てる（二重実行・冪等性、権限の抜け、他人のデータへの到達、署名の検証漏れ、競合、金額の改ざん、再送）。(3) 仮説ごとに、§8.1 の雛形でテストを書く（`baseline:` と `attack:`）。上限は5本。(4) `torus attack record ...` で登録。(5) `torus attack run --id ATK-xxxx` で実行し、結果を確かめる。穴がなく防御されていたら、`record --expect-defended` で回帰として残す。
3. **守ること**：本番に触れない（環境変数・接続先・実データを使わない。外部通信を書かない。DB は一時の入れ物か、コードに既にあるメモリ上の差し替えを使う）。静的検査で見つかる単純な指摘（既存の SEC-INJ など）は対象外（`torus check` に任せる）。推測だけで書かない：落ちた、または防御されたことを実行で確かめたものだけ報告する。`torus attack waive` は使わない（利用者に尋ねる）。外部のサービス・他人のシステムへ攻撃しない。
4. **出力**（40 行以内。§10 の形に合わせる）：

```
### 実証した攻撃シナリオ
ATK-0001 [payment] 同じ冪等キーの並行リクエストで二重課金（src/payment/charge.ts:L12）
### 再現テストのパス
.torus/attacks/tests/ATK-0001-double-charge.test.ts
### 推奨する修正方針
ATK-0001 — 冪等キーの確認と記録を1つのトランザクションにする
### 防御を確認できたもの
ATK-0002 [auth] 他人の注文の更新（回帰として登録）
```

実証できたものがなければ「実証した攻撃なし」と書く。穴を直すのは本体のエージェントで、直したら `torus attack run` を終了コード 0 になるまで繰り返す（最大3回）。

## 10. 出力（`torus attack run` のレポート）

既存の日本語のレポート（`## ` の見出し、`- ` の箇条書き、末尾に `注意：...`）の形に合わせる。

```
# 攻撃テストの結果（3 件を実行）

## 実証した攻撃シナリオ
- ATK-0001 [payment] 同じ冪等キーの並行リクエストで二重課金（src/payment/charge.ts）
  筋書き：同じ key で charge を並行に2回呼ぶ

## 再現テストのパス
- .torus/attacks/tests/ATK-0001-double-charge.test.ts
  再現：node --test .torus/attacks/tests/ATK-0001-double-charge.test.ts

## 推奨する修正方針
- ATK-0001 — key の存在確認と記録を1つのトランザクション（または一意制約）にする

## 修正済み（回帰テストとして残ります）
- ATK-0002 [auth] 他人の注文の更新

## 判定できなかった攻撃
- ATK-0003 テストが壊れています（理由：load-error）

注意：実証された攻撃が1件あります。直してから、もう一度 torus attack run を実行してください。
```

各節は該当がなければ出さない（全部なければ `すべて防御されています。` の1行）。`--json` は `{ "outcome": "demonstrated"|"inconclusive"|"clean", "results": [{ "id", "status", "outcome", "reason", "ms" }] }` を1文書で出す。フックの文：

- `hook.attackRequest`：`[Torus Code] この作業はセキュリティ上重要な領域（{areas}）を変更しました。終了する前に Agent ツールで subagent_type "torus-code:torus-attacker" を呼び、攻撃テストで穴を実証してください。実証された穴は直し、torus attack run が終了コード 0 になるまで繰り返して（最大 3 回）、最後に「実証した攻撃／直した内容／未解決」を報告してください。`
- `hook.attackUnfixed`：`[Torus Code] 終了する前に、実証された未修正の攻撃を直してください：\n{list}\n直したら torus attack run で確かめてください。`（`list` は `- ATK-0001 {title}（{file}）`）
- `hook.attackProjects`：`攻撃を頼むプロジェクト：{list}`

### 追加する辞書のキー（ja.json・en.json の両方。名前の一致は i18n の試験が見る）

`profile.err.attackMode`、`hook.attackRequest`、`hook.attackUnfixed`、`hook.attackProjects`、`cli.attack.usage`、`cli.attack.disabled`、`cli.attack.noFiles`、`cli.attack.materialTitle`、`cli.attack.areas`、`cli.attack.noAreas`、`cli.attack.scope`、`cli.attack.existing`、`cli.attack.template`、`cli.attack.next`、`cli.attack.recorded`、`cli.attack.rejected`、`cli.attack.limit`、`cli.attack.refused`、`cli.attack.prod`、`cli.attack.waived`、`cli.attack.status.line`、`cli.attack.err.id`、`cli.attack.err.reason`、`attack.report.title`、`attack.report.demonstrated`、`attack.report.scenario`、`attack.report.testPath`、`attack.report.repro`、`attack.report.fix`、`attack.report.fixed`、`attack.report.inconclusive`、`attack.report.clean`、`attack.report.nextRun`、`attack.reason.<理由コード>`（`baseline-failed`・`no-tests`・`load-error`・`non-assertion`・`timeout`・`no-runner`・`tampered`・`budget`・`never-failed`・`runner-unsupported`）、`attack.category.<auth|payment|external_api|db_write|crypto|race|replay|other>`、`attack.lint.<理由コード>`（§6.4 の拒否理由）、`usage` に `attack` の行（`cli.usage.attack`）。

## 11. 実装の分担

### Builder（実装）

新規：
- `src/core/attack/areas.ts`（`AREAS`、`detectAreas`、§4）
- `src/core/attack/registry.ts`（`readRegistry`／`writeRegistry`／`transition`、§8.3・8.4。型 `AttackEntry`、`AttackStatus`）
- `src/core/attack/runner.ts`（`runAttack(entry, paths, opts?): Promise<AttackRun>`（非同期。プロセスグループの管理に spawn を使うため）、環境の作成、`RUNNERS`、タイムアウト、`parseResults`、`tampered` 検査、§6・§8.2）
- `src/core/attack/lint.ts`（§6.4）
- `src/core/attack/report.ts`（§10 の出力と `--json`）
- `src/core/attack/stop.ts`（§7 の `attackStop`）
- `src/core/attack/index.ts`（`ATTACK_LIMITS`、型、再公開）
- `agents/torus-attacker.md`（§9）

変更：
- `src/cli.ts`：`case "attack": return cmdAttack(rest);`、`cmdAttack`（5つの動作を `src/core/attack/` の関数へ振るだけ。cli.ts には処理を置かない）、`usage()` に1行
- `src/hooks.ts`：`stop()` に §7 の呼び出し（`StopTarget` を export。処理は足さない）
- `src/core/profile.ts`：`AttackMode`、`Profile.attackMode?`、`parseProfile`（検証と、指定があるときだけ出力に含める）
- `src/core/session.ts`：`SessionMeta` の3項目と既定値
- `locales/ja.json`・`locales/en.json`：§10 のキー
- `README.md`（機能の説明、`attackMode`、安全装置の限界、回帰テストの扱い。ライセンスの欄は触らない）
- 単体テスト：`test/attack-areas.test.ts`、`test/attack-registry.test.ts`、`test/attack-lint.test.ts`、`test/attack-runner.test.ts`（判定 §8.2 の表と遷移 §8.3 を網羅）、`test/profile.test.ts`（既存があれば追記）

完了の条件：`npm test` が既存の期待値を1つも変えずに通る。

### Tester（試験）

実装を待たずに書ける：入出力・ファイルの形・終了コードは §5・§8.4・§10 が正。

- `test/fixtures/attack/`（意図的に穴を含む最小のサンプル。それぞれ、プロジェクトのルートを模した小さなフォルダ）
  - `double-charge/src/payment/charge.ts`：冪等キーの確認と記録が別々で、並行に呼ぶと二重に課金される。`charge`・`resetStore`・`chargeCount` を export（§8.1 の雛形が動く形）。
  - `sql-via-variable/src/db/users.ts`：`const where = "id = " + id; db.query("SELECT ... WHERE " + where)` のように変数を経由して組み立て、ast-grep の SEC-INJ-002 をすり抜ける（フィクスチャ自体で `torus check` が違反を出さないことも確かめる）。差し替えの DB（メモリ上）に対して、`' OR '1'='1` で他人の行が取れる。
  - `missing-authz/src/orders/update.ts`：所有者の確認がなく、別の利用者が他人の注文を更新できる。
  - 各フォルダに、固定の穴を直した `*.fixed.ts`（試験が差し替えて「修正後は defended → fixed」を確かめる用）。
- `test/fixtures/attack/<name>/.torus/attacks/tests/` に、攻撃テストの見本（エージェントが書くはずの形。`baseline:` と `attack:`）。壊れた見本（構文エラー、`baseline` が失敗、`attack` が例外 `TypeError`）も1つずつ。禁止事項に触れる見本（`child_process`、外部 URL）も。
- `test/attack-cli.test.ts`（外から `runCli` で叩く。`test/helpers.ts` の `setupProject`・`runCli`・`runHookProc` を使う）
  - `attack --changed --json`：git の一時リポジトリで、変更ファイルが `files` に入り、`areas` が正しい。`--diff HEAD~1` との違い。重要領域のない変更は `areas: []` で終了コード 0。
  - `record`：成功（ID の採番、改名、登録簿の形）、置き場所の外（`..`、シンボリックリンク）、禁止事項、上限（6本目）で終了コード 3。
  - `run`：double-charge が `demonstrated`・終了コード 1、`*.fixed.ts` に差し替えて `fixed`・終了コード 0、さらに壊すと `regressed`・1、壊れた見本は `inconclusive`・4（理由コードも）、`NODE_ENV=production` を親に付けると 3、秘密らしい環境変数（`API_KEY=...`）がテストに渡らない（テストが `process.env` を読む見本は lint で拒否されるので、`TORUS_ATTACK` だけを見る専用の見本で確かめる）、時間切れ（無限ループの見本を `TORUS_ATTACK_TIMEOUT_MS` で短くして確かめる。この環境変数は試験用に Builder が `perTestTimeoutSec` の上書きとして対応する）。
  - 出力：§10 の節の見出しと、`--json` の形。`TORUS_LANG=en` で英語。
  - `TORUS_ATTACK_DISABLE=1` と `attackMode: off` の動作（§2）。
- `test/attack-hook.test.ts`（Stop）
  - 既存の素材（`SQL_VIOLATION`・`CLEAN_CODE`・130 行の定数）では攻撃の依頼が出ない（§7 の根拠を固定）。
  - `src/payment/charge.ts` を書いて stop → `torus-code:torus-attacker` を含む block が1回だけ。2回目は出ない。`attackMode: off` では出ない。`enabled` では無関係な変更でも出る。
  - 登録簿に `demonstrated` を置いて stop → `hook.attackUnfixed` の block。同じ攻撃では2回まで（`MAX_ATTACK_BLOCKS`）。`rounds: 3`・`waived` では止めない。`stop_hook_active: true` でも、実証済み未修正の攻撃だけは同じ上限の範囲で止める（必須違反・依頼は出さない）。上限に達したら止めない。
  - レビューの依頼（130 行）と攻撃の依頼が同時に該当するとき、1つの block に両方の文が入る。
  - 必須違反があるときは、違反の block が先で、攻撃の文が混ざらない。
- 判定表の確認用に、`test/attack-fixtures-helper.ts`（一時リポジトリへフィクスチャをコピーして `git init`・コミットする補助）。
- Python の試験は、`python3` と `pytest` がなければ `skip`。

## 12. 迷った点・Builder への注意

- node の TAP 出力（`--test-reporter=tap`）の診断の形（`code: 'ERR_ASSERTION'`）は、Node 26 で実際の出力を見て `parseResults` の正規表現を決める。取れないときは `--test-reporter=junit` に切り替える（名前による区別は変えない）。
- `--permission` の適用範囲（読み書き・子プロセスの禁止）も Node 26 で確認する。使えない場合は、§6.4 の検査と `tampered` の検査で補い、README に限界を書く。
- 隔離は本体のコードが自前で外部サービスの鍵を持っている場合（設定ファイルを読む、など）を完全には防げない。攻撃役には、差し替え・メモリ上の入れ物で書くよう強く指示し、lint でファイル読み込み（`fs.readFile` で `.env`・`.json` の設定）も拒否側に倒す。
- 同じ Stop で複数の block を出せない（`stop_hook_active`）ため、攻撃とレビューは1つの block にまとめた。分けたい場合は、攻撃を先に出し、レビューは次の停止に回す案もあるが、同じ作業の中で2回目が出せないので採らない。
- 登録簿とテストをコミットする前提（回帰テストのため）。公開リポジトリへ出すときに、攻撃の筋書き（穴の説明）が見えてしまう点は、運用側の判断（このリポジトリの公開・ライセンスの扱いは本設計の対象外）。
- v1 の実行は typescript・javascript・python。rust・go・java は判定と材料の提示だけ（登録は拒否）。

## 13. 安全装置の追加（2026-12-03 レビュー後。方針：判定できないときは通さない。ただし上限つき）

- 判定：失敗がないのに終了コードが 0 でない・null は `abnormal-exit`、TAP の計画行（`1..N`）と最上位の結果の件数が合わない・計画行がないは `incomplete-report`、attack の SKIP/TODO（node）・skipped/xfail（pytest）は `skipped-attack`。permission 下では、レポートを閉じるときの fsync の拒否で終了コードが 1 になる（node v26 で確認）ので、その既知の雑音だけは 0 とみなす。lint は `process.exit`・`process.exitCode`・`sys.exit`・`os._exit`・`.skip(`・`.todo(`・`.only(`・`{ skip`・`pytest.mark.skip|xfail`・`pytest.skip(` を拒否する（`forced-exit`・`skip-test`）。
- 遷移：実証済み（demonstrated）は、再実行が判定不能（timeout・load-error・tampered・budget・test-modified・abnormal-exit など）でも demonstrated のまま。理由は `lastRun`。全体の予算超過で飛ばしたものは状態を変えない（報告にだけ出す）。
- 書き換え：登録時にテストの sha256 を `testSha256` に持つ。run で食い違えば実行せず `test-modified`。作り直すときは `record --replace <ID>`（ハッシュを更新し、状態は registered に戻し、実証・修正済みだったなら `wasDemonstrated` を残す）。PreToolUse は、登録簿と `ATK-` で始まる登録済みテストへの Write・Edit・MultiEdit・NotebookEdit を拒む（`ATK-` で始まらない下書きは通す）。登録簿が壊れて読めないとき、Stop はセッションごとに1回だけ止めて知らせる。
- サンドボックス：node は `--permission` が使えなければ実行せず `no-sandbox`。python は隔離がないので、`TORUS_ATTACK_ALLOW_UNSANDBOXED=1` のときだけ実行する。pytest は `-c /dev/null -o addopts= --rootdir=<置き場所> --confcutdir=<置き場所>` で、プロジェクトの設定に左右されない。
- 本番データへの道：node の作業ディレクトリは新しい一時ディレクトリ（`<一時>/cwd`）、`DOTENV_CONFIG_PATH` は存在しないファイル。run の前に、置き場所の中のすべてのファイルに lint をかける。`TORUS_ATTACK_TIMEOUT_MS` は `Math.min` で1本の上限（20秒）を超えない。
- 残る限界：OS の段階でのネットワーク遮断はしていない（permission は通信を止めず、プロキシの設定は従うクライアントにしか効かない）。登録簿を Bash で書き換えられると手元では守れない（CI で `torus attack run`）。強い隔離が要るならコンテナか CI で回す。
