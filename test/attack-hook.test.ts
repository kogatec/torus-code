import "./helpers.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CLEAN_CODE, git, runCli, runHookProc, setupProject, SQL_VIOLATION, write, type RunResult } from "./helpers.ts";
import { FIXTURES, setAttackEvery, setAttackMode, writeRegistry } from "./attack-fixtures-helper.ts";
import { parseProfile } from "../src/core/profile.ts";

// Stop フック（§7）への組み込みを確かめる。フックの中ではテストを実行せず、登録簿を読むだけ。
// 実装は Builder の作業中のため、ここは落ちてよい。

const ATTACKER = "torus-code:torus-attacker";
const UNFIXED = "実証された未修正の攻撃を直してください";
const REVIEW_LINES = "を変更しました";

/** Stop フックの出力（block のとき）。block 以外の形は試験の対象にしない */
interface Block {
  decision: string;
  reason: string;
}

function json(r: RunResult): Block | null {
  return r.stdout.trim() ? (JSON.parse(r.stdout) as Block) : null;
}

/** Claude Code と同じ順序（pre → 書き込み → post）で Write を再現する（hooks.test.ts と同じ形） */
function writeFile(root: string, session: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  const input = { session_id: session, cwd: root, tool_name: "Write", tool_input: { file_path: file, content } };
  runHookProc("pre-tool-use", { ...input, hook_event_name: "PreToolUse" }, root);
  write(root, rel, content);
  runHookProc("post-tool-use", { ...input, hook_event_name: "PostToolUse" }, root);
}

function stop(root: string, session: string, stopHookActive = false, env: NodeJS.ProcessEnv = {}): RunResult {
  return runHookProc("stop", { session_id: session, stop_hook_active: stopHookActive }, root, env);
}

/** 決済のファイル（フィクスチャの穴ありの版）の中身 */
function chargeSource(): string {
  return fs.readFileSync(path.join(FIXTURES, "double-charge", "src", "payment", "charge.ts"), "utf8");
}

/** 登録簿の1件。状態と回数だけ変えて使う */
function attack(status: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "ATK-0001",
    title: "同じ冪等キーの並行リクエストで二重課金",
    category: "payment",
    language: "typescript",
    testFile: ".torus/attacks/tests/ATK-0001-double-charge.test.ts",
    targets: ["src/payment/charge.ts"],
    scenario: "同じ key で charge を並行に2回呼ぶ",
    fix: "key の確認と記録を1つにする",
    status,
    rounds: 0,
    regressed: false,
    createdAt: "2026-12-03T10:00:00.000Z",
    lastRun: { at: "2026-12-03T10:05:00.000Z", outcome: "exploited", reason: null, ms: 840 },
    waived: null,
    ...overrides,
  };
}

// ---- 攻撃役の依頼（§7 の3） -----------------------------------------------------

test("決済のファイルを変えて stop：攻撃役の依頼が1回だけ出る（attackEvery: 1。続きの stop では出ない）", () => {
  const { root } = setupProject();
  setAttackEvery(root, 1);
  writeFile(root, "s1", "src/payment/charge.ts", chargeSource());

  const first = json(stop(root, "s1"));
  assert.equal(first?.decision, "block");
  assert.ok(first.reason.includes(ATTACKER), first.reason);

  assert.equal(stop(root, "s1").stdout, "", "依頼が2回出た");
});

test("attackMode: off では、決済の変更でも攻撃役を頼まない", () => {
  const { root } = setupProject();
  setAttackMode(root, "off");
  writeFile(root, "s1", "src/payment/charge.ts", chargeSource());
  assert.equal(stop(root, "s1").stdout, "");
});

test("attackMode: enabled では、無関係な変更でも攻撃役を頼む。auto では頼まない", () => {
  const auto = setupProject();
  writeFile(auto.root, "s1", "src/util.ts", CLEAN_CODE);
  assert.equal(stop(auto.root, "s1").stdout, "", "auto で無関係な変更に依頼が出た");

  const enabled = setupProject();
  setAttackMode(enabled.root, "enabled");
  setAttackEvery(enabled.root, 1);
  writeFile(enabled.root, "s1", "src/util.ts", CLEAN_CODE);
  const out = json(stop(enabled.root, "s1"));
  assert.equal(out?.decision, "block");
  assert.ok(out.reason.includes(ATTACKER), out.reason);
});

test("TORUS_ATTACK_DISABLE=1 では、決済の変更でも攻撃役を頼まない", () => {
  const { root } = setupProject();
  writeFile(root, "s1", "src/payment/charge.ts", chargeSource());
  const r = stop(root, "s1", false, { TORUS_ATTACK_DISABLE: "1" });
  assert.ok(!r.stdout.includes(ATTACKER), r.stdout);
});

test("必須違反があるときは、違反の block が先で、攻撃の文が混ざらない。直したあとに攻撃役の依頼が出る", () => {
  const { root } = setupProject();
  setAttackEvery(root, 1);
  writeFile(root, "s1", "src/payment/charge.ts", SQL_VIOLATION);
  const violation = json(stop(root, "s1"));
  assert.equal(violation?.decision, "block");
  assert.ok(violation.reason.startsWith("[Torus Code] 終了する前に、この作業で入った必須原則の違反を直してください"), violation.reason);
  assert.ok(!violation.reason.includes(ATTACKER), "違反の block に攻撃の文が混ざった");

  // 続き（stop_hook_active）では、依頼は出さない（§7 の 0）
  assert.ok(!stop(root, "s1", true).stdout.includes(ATTACKER));

  writeFile(root, "s1", "src/payment/charge.ts", chargeSource());
  const request = json(stop(root, "s1"));
  assert.equal(request?.decision, "block");
  assert.ok(request.reason.includes(ATTACKER), request.reason);
});

test("レビューの依頼（130 行）と攻撃役の依頼が同時に当たるとき、1つの block に両方の文が入る", () => {
  const { root } = setupProject();
  setAttackEvery(root, 1);
  const big = Array.from({ length: 130 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  writeFile(root, "s1", "src/payment/charge.ts", big);

  const r = stop(root, "s1");
  const out = json(r);
  assert.equal(out?.decision, "block", "block が1つの JSON になっていない");
  assert.ok(out.reason.includes(REVIEW_LINES), out.reason);
  assert.ok(out.reason.includes('subagent_type "torus-code:torus-reviewer"'), out.reason);
  assert.ok(out.reason.includes(ATTACKER), out.reason);
  assert.equal(stop(root, "s1").stdout, "", "2回目に依頼が出た");
});

test("既存の試験の素材（SQL の違反・130 行の定数）では、攻撃役の依頼は出ない", () => {
  const { root } = setupProject();
  writeFile(root, "s1", "src/repo.ts", SQL_VIOLATION);
  const violation = json(stop(root, "s1"));
  assert.ok(violation, "必須の違反で止まらなかった");
  assert.ok(violation.reason.includes("[SEC-INJ-002]"));
  assert.ok(!violation.reason.includes(ATTACKER));

  writeFile(root, "s1", "src/repo.ts", CLEAN_CODE);
  const big = Array.from({ length: 130 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
  writeFile(root, "s1", "src/big.ts", big);
  const review = json(stop(root, "s1"));
  assert.ok(review, "レビューの依頼で止まらなかった");
  assert.ok(review.reason.includes(REVIEW_LINES), review.reason);
  assert.ok(!review.reason.includes(ATTACKER), "既存の素材で攻撃役が頼まれた");
});

// ---- 登録簿の実証済み未修正（§7 の2） -------------------------------------------

test("登録簿に demonstrated があれば止める。同じ攻撃では2回まで止め、3回目は止めない", () => {
  const { root } = setupProject();
  writeRegistry(root, [attack("demonstrated")]);
  writeFile(root, "s1", "src/util.ts", CLEAN_CODE);

  for (let i = 1; i <= 2; i++) {
    const out = json(stop(root, "s1"));
    assert.equal(out?.decision, "block", `${i} 回目`);
    assert.ok(out.reason.includes(UNFIXED), out.reason);
    assert.ok(out.reason.includes("ATK-0001"), out.reason);
  }
  assert.equal(stop(root, "s1").stdout, "", "3 回目も止めた");
  assert.ok(!fs.existsSync(path.join(root, ".torus", "cache", "attack")), "フックでテストを実行した");
});

test("attackMode: off では、実証済み未修正があっても止めない", () => {
  const { root } = setupProject();
  setAttackMode(root, "off");
  writeRegistry(root, [attack("demonstrated")]);
  writeFile(root, "s1", "src/util.ts", CLEAN_CODE);
  assert.equal(stop(root, "s1").stdout, "");
});

test("rounds が 3 の攻撃と、waived の攻撃では止めない", () => {
  const atRounds = setupProject();
  writeRegistry(atRounds.root, [attack("demonstrated", { rounds: 3 })]);
  writeFile(atRounds.root, "s1", "src/util.ts", CLEAN_CODE);
  assert.equal(stop(atRounds.root, "s1").stdout, "", "rounds 3 で止めた");

  const waived = setupProject();
  writeRegistry(waived.root, [attack("waived", { waived: { reason: "受け入れる", at: "2026-12-03T10:10:00.000Z" } })]);
  writeFile(waived.root, "s1", "src/util.ts", CLEAN_CODE);
  assert.equal(stop(waived.root, "s1").stdout, "", "waived で止めた");
});

test("stop_hook_active が真でも、実証済み未修正なら上限の範囲で止める。必須違反と依頼は出さない", () => {
  const { root } = setupProject();
  writeRegistry(root, [attack("demonstrated")]);
  writeFile(root, "s1", "src/repo.ts", SQL_VIOLATION);
  writeFile(root, "s1", "src/util.ts", CLEAN_CODE);

  const first = json(stop(root, "s1", true));
  assert.equal(first?.decision, "block");
  assert.ok(first.reason.includes(UNFIXED), first.reason);
  assert.ok(!first.reason.includes("必須原則の違反"), "続きで違反を止めた");
  assert.ok(!first.reason.includes(ATTACKER), "続きで依頼を出した");

  assert.equal(json(stop(root, "s1", true))?.decision, "block", "2 回目");
  assert.equal(stop(root, "s1", true).stdout, "", "上限を超えて止めた");
});

test("登録簿が壊れていたら、セッションごとに1回だけ止めて知らせる。フック自体は失敗しない", () => {
  const { root } = setupProject();
  write(root, ".torus/attacks/registry.json", "{ 壊れている");
  writeFile(root, "s1", "src/util.ts", CLEAN_CODE);
  const first = stop(root, "s1");
  assert.equal(first.status, 0);
  const blocked = json(first);
  assert.ok(blocked, "壊れた登録簿で止まらなかった");
  assert.ok(blocked.reason.includes("攻撃の登録簿"), blocked.reason);
  const second = stop(root, "s1");
  assert.equal(second.status, 0);
  assert.equal(second.stdout, "", "同じセッションで2回止めた");
});

// ---- 作業の回数を数えて頼む（attackEvery。既定は 5） -------------------------------

/** git で最初のコミットを済ませ、その HEAD を返す（新しいコードの基準になる） */
function committed(root: string): string {
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  return git(root, "rev-parse", "HEAD").trim();
}

/** 決済のファイルに1行足して書き、その応答を終える（重要領域を変えた作業1回） */
function payWork(root: string, session: string, n: number): RunResult {
  writeFile(root, session, "src/payment/charge.ts", `${chargeSource()}\nexport const work${n} = ${n};\n`);
  return stop(root, session);
}

test("重要領域を変えた作業が5回たまったら（セッションをまたいでも）、5回目の終了時に、前回からの新しいコードだけを攻撃するよう頼む。頼んだあとは数え直す", () => {
  const { root } = setupProject();
  const base = committed(root);
  for (let i = 1; i <= 3; i++) assert.ok(!payWork(root, "w1", i).stdout.includes(ATTACKER), `${i} 回目で頼んだ`);
  assert.ok(!payWork(root, "w2", 4).stdout.includes(ATTACKER), "4 回目で頼んだ");
  const fifth = json(payWork(root, "w2", 5));
  assert.equal(fifth?.decision, "block");
  assert.ok(fifth.reason.includes(ATTACKER), fifth.reason);
  assert.ok(fifth.reason.includes(`torus attack --diff ${base}`), fifth.reason);
  for (let i = 6; i <= 9; i++) assert.ok(!payWork(root, "w2", i).stdout.includes(ATTACKER), `頼んだあとの ${i - 5} 回目で頼んだ`);
});

test("重要領域を変えていない終了（変更のない続き・関係ないファイルだけの変更）は、作業として数えない", () => {
  const { root } = setupProject();
  setAttackEvery(root, 2);
  assert.ok(!payWork(root, "w3", 1).stdout.includes(ATTACKER));
  assert.ok(!stop(root, "w3").stdout.includes(ATTACKER), "変更のない終了を数えた");
  writeFile(root, "w3", "src/util.ts", CLEAN_CODE);
  assert.ok(!stop(root, "w3").stdout.includes(ATTACKER), "関係ないファイルの変更を数えた");
  assert.ok(payWork(root, "w3", 2).stdout.includes(ATTACKER), "2 回目の作業で頼まなかった");
});

test("torus attack window：数えた作業と材料のコマンドを示し、--start で数え直す（手動で攻撃するとき）", () => {
  const { root } = setupProject();
  const base = committed(root);
  payWork(root, "w4", 1);
  payWork(root, "w4", 2);
  const status = JSON.parse(runCli(["attack", "window", "--json", "--project", root], { cwd: root }).stdout) as { count: number; every: number; command: string };
  assert.deepEqual(status, { ...status, count: 2, every: 5, command: `torus attack --diff ${base}` });
  const started = runCli(["attack", "window", "--start", "--project", root], { cwd: root });
  assert.equal(started.status, 0, started.stderr);
  assert.ok(started.stdout.includes(`torus attack --diff ${base}`), started.stdout);
  const after = JSON.parse(runCli(["attack", "window", "--json", "--project", root], { cwd: root }).stdout) as { count: number };
  assert.equal(after.count, 0);
});

test("profile.yaml の attackEvery は 1〜100 の整数だけを受け付け、省略すると持たない（既定の 5 を使う）", () => {
  const base = "primary: security-resilience\n";
  assert.equal(parseProfile(base).attackEvery, undefined);
  assert.equal(parseProfile(`${base}attackEvery: 3\n`).attackEvery, 3);
  for (const bad of ["0", "101", "2.5", "abc"]) assert.throws(() => parseProfile(`${base}attackEvery: ${bad}\n`), /attackEvery/, bad);
});
