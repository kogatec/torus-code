import "./helpers.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { git, runCli, write, type RunResult } from "./helpers.ts";
import {
  applyVariant,
  FIXTURES,
  gitInit,
  readRegistry,
  setAttackMode,
  setupAttackProject,
  stageAttack,
  stageSample,
} from "./attack-fixtures-helper.ts";

// torus attack の CLI を子プロセスで叩く。判定の表（§8.2）と遷移（§8.3）、安全装置（§6）、出力（§5・§10）を確かめる。
// 実装は Builder の作業中のため、ここは落ちてよい（実装が無い・仕様と違う、のどちらかを報告で分ける）。

/** attack --changed --json の出力（§5.1）のうち、試験で見る部分 */
interface Material {
  version: number;
  ref: string;
  testDir: string;
  limits: { maxTestsPerRound: number; perTestTimeoutSec: number };
  runners: { typescript: string | null };
  files: { file: string; areas: string[]; hits: { category: string }[] }[];
}

/** attack run --json の出力（§10）のうち、試験で見る部分 */
interface RunOutput {
  outcome: string;
  results: { id: string; status: string; reason?: string | null }[];
}

interface RecordOpts {
  title?: string;
  category?: string;
  target?: string[];
  expectDefended?: boolean;
}

/** torus attack record を、登録の共通の引数で呼ぶ */
function recordAttack(root: string, file: string, opts: RecordOpts = {}): RunResult {
  const args = ["attack", "record", "--file", file, "--title", opts.title ?? "二重課金", "--category", opts.category ?? "payment"];
  for (const target of opts.target ?? ["src/payment/charge.ts"]) args.push("--target", target);
  args.push("--scenario", "同じ key で charge を並行に2回呼ぶ", "--fix", "key の確認と記録を1つにする", "--project", root);
  if (opts.expectDefended) args.push("--expect-defended");
  return runCli(args, { cwd: root });
}

/** torus attack run（--id を並べられる）。結果は --json で受け取る */
function runAttack(root: string, ids: string[] = [], env: NodeJS.ProcessEnv = {}): RunResult {
  const args = ["attack", "run"];
  for (const id of ids) args.push("--id", id);
  args.push("--json", "--project", root);
  return runCli(args, { cwd: root, env });
}

function runOutput(r: RunResult): RunOutput {
  return JSON.parse(r.stdout) as RunOutput;
}

function registryCount(root: string): number {
  const file = path.join(root, ".torus", "attacks", "registry.json");
  return fs.existsSync(file) ? readRegistry(root).attacks.length : 0;
}

/** attack --changed --json を呼び、成功を確かめて材料を返す */
function material(root: string, extra: string[] = []): Material {
  const r = runCli(["attack", "--changed", "--json", "--project", root, ...extra], { cwd: root });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Material;
}

/** 写してあるサンプルの src/payment/charge.ts の末尾に、1行だけ足して変更にする */
function touchCharge(root: string): void {
  const file = path.join(root, "src", "payment", "charge.ts");
  fs.appendFileSync(file, "// 変更\n");
}

// ---- attack --changed（材料の提示） -------------------------------------------

test("attack --changed --json：変更した重要領域のファイルを材料に出し、重要領域のない変更は areas が空", () => {
  const root = setupAttackProject("double-charge");
  gitInit(root);
  touchCharge(root);
  write(root, "src/util/format.ts", "export const f = 1;\n");
  write(root, "README.md", "# 変更（対応言語ではない）\n");

  const out = material(root);
  assert.equal(out.version, 1);
  assert.equal(out.ref, "HEAD");
  assert.equal(out.testDir, ".torus/attacks/tests");
  assert.equal(out.limits.maxTestsPerRound, 5);
  assert.equal(out.limits.perTestTimeoutSec, 20);
  assert.equal(out.runners.typescript, "node");

  const files = new Map(out.files.map((f) => [f.file, f]));
  assert.deepEqual([...files.keys()].sort(), ["src/payment/charge.ts", "src/util/format.ts"]);
  assert.ok(files.get("src/payment/charge.ts")?.areas.includes("payment"));
  assert.ok(files.get("src/payment/charge.ts")?.hits.some((h) => h.category === "payment"));
  assert.deepEqual(files.get("src/util/format.ts")?.areas, []);
});

test("attack --changed：既定は HEAD との差分で、コミット済みの変更は含まない。--diff HEAD~1 で含む", () => {
  const root = setupAttackProject("double-charge");
  gitInit(root);
  touchCharge(root);
  git(root, "commit", "-q", "-am", "課金を変えた");

  assert.deepEqual(material(root).files, []);
  const since = material(root, ["--diff", "HEAD~1"]);
  assert.deepEqual(
    since.files.map((f) => f.file),
    ["src/payment/charge.ts"],
  );
  assert.equal(since.ref, "HEAD~1");
});

test("attack --changed（人が読む出力）：見出しと、登録の手順の続きを出す", () => {
  const root = setupAttackProject("double-charge");
  gitInit(root);
  touchCharge(root);
  const r = runCli(["attack", "--changed", "--project", root], { cwd: root });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^# 攻撃の材料（\d+ ファイル）/m);
  for (const heading of ["## 重要領域", "## 攻撃してよい範囲", "## 書き方の雛形", "## 手順の続き"]) {
    assert.ok(r.stdout.includes(heading), heading);
  }
  assert.ok(r.stdout.includes("torus attack record --file"));
  assert.ok(r.stdout.includes(".torus/attacks/tests/"));
});

test("attack --changed：英語で出せる（TORUS_LANG=en）", () => {
  const root = setupAttackProject("double-charge");
  gitInit(root);
  touchCharge(root);
  const r = runCli(["attack", "--changed", "--project", root], { cwd: root, env: { TORUS_LANG: "en" } });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /攻撃の材料/);
});

test("sql-via-variable のフィクスチャは SEC-INJ-002 をすり抜ける（直接の連結なら捕まる。対照）", () => {
  const root = setupAttackProject("sql-via-variable");
  const clean = runCli(["check", "--json"], { cwd: root });
  assert.doesNotMatch(clean.stdout, /SEC-INJ-002/i, "変数を経由した組み立てが捕まった");

  // 対照：同じことを1つの式で書けば捕まる（検査は動いている）
  write(root, "src/db/direct.ts", 'export const q = (id: string) => "SELECT * FROM users WHERE id = " + id;\n');
  const control = runCli(["check", "--json"], { cwd: root });
  assert.match(control.stdout, /SEC-INJ-002/i, "直接の連結も捕まらない（検査が動いていない）");
});

// ---- record（登録） ------------------------------------------------------------

test("record：成功。ID を採番し、ファイルを ATK-0001-<slug>.test.ts に改名して、登録簿に registered で入れる", () => {
  const root = setupAttackProject("double-charge");
  const staged = stageAttack(root, "double-charge", "double-charge");
  const r = recordAttack(root, staged);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ATK-0001 を登録しました/);

  const renamed = path.join(root, ".torus", "attacks", "tests", "ATK-0001-double-charge.test.ts");
  assert.ok(fs.existsSync(renamed), "改名されていない");
  assert.ok(!fs.existsSync(staged), "元の名前が残っている");

  const registry = readRegistry(root);
  assert.equal(registry.nextId, 2);
  const entry = registry.attacks[0];
  assert.equal(entry?.id, "ATK-0001");
  assert.equal(entry?.status, "registered");
  assert.equal(entry?.category, "payment");
  assert.equal(entry?.language, "typescript");
  assert.equal(entry?.testFile, ".torus/attacks/tests/ATK-0001-double-charge.test.ts");
  assert.deepEqual(entry?.targets, ["src/payment/charge.ts"]);
});

test("record：置き場所の外（別のフォルダ・シンボリックリンク）は登録しない（終了コード 3）", () => {
  const root = setupAttackProject("double-charge");
  const body = fs.readFileSync(path.join(FIXTURES, "double-charge", "attacks", "attack.txt"), "utf8");
  const outside = write(root, "src/evil.test.ts", body);
  assert.equal(recordAttack(root, outside).status, 3);

  const staged = stageAttack(root, "double-charge", "linked");
  const link = path.join(root, ".torus", "attacks", "tests", "via-link.test.ts");
  fs.symlinkSync(staged, link);
  assert.equal(recordAttack(root, link).status, 3, "シンボリックリンクが通った");
  assert.equal(registryCount(root), 0);
});

test("record：禁止事項に触れる見本は拒む（終了コード 3）。TORUS_ATTACK だけを読む見本は通る", () => {
  const root = setupAttackProject("double-charge");
  for (const sample of ["forbidden-child-process", "forbidden-process-env", "forbidden-dotenv", "forbidden-external-url"]) {
    const file = stageSample(root, sample, sample);
    assert.equal(recordAttack(root, file).status, 3, sample);
  }
  assert.equal(registryCount(root), 0, "拒んだものが登録簿に入った");

  const allowed = stageSample(root, "env-probe", "env-probe");
  assert.equal(recordAttack(root, allowed).status, 0, "TORUS_ATTACK だけの見本まで拒んでいる");
});

test("record：1回の登録は 5 本まで。6 本目は拒む（終了コード 3）", () => {
  const root = setupAttackProject("double-charge");
  const body = 'import { test } from "node:test";\ntest("baseline: 何もしない", () => {});\ntest("attack: 何もしない", () => {});\n';
  for (let i = 1; i <= 6; i++) {
    const file = write(root, `.torus/attacks/tests/probe-${i}.test.ts`, body);
    const r = recordAttack(root, file, { title: `探針${i}` });
    assert.equal(r.status, i <= 5 ? 0 : 3, `${i} 本目`);
  }
  assert.equal(readRegistry(root).attacks.length, 5);
});

test("record：引数が足りなければ終了コード 2", () => {
  const root = setupAttackProject("double-charge");
  const staged = stageAttack(root, "double-charge", "double-charge");
  const r = runCli(["attack", "record", "--file", staged, "--project", root], { cwd: root });
  assert.doesNotMatch(r.stderr, /不明なコマンド/, "attack のコマンドがまだ無い");
  assert.equal(r.status, 2);
});

// ---- run（実行と判定） ----------------------------------------------------------

test("run：穴のある版は demonstrated（終了コード 1）。登録簿の状態も demonstrated になる", () => {
  const root = setupAttackProject("double-charge");
  assert.equal(recordAttack(root, stageAttack(root, "double-charge", "double-charge")).status, 0);

  const r = runAttack(root, ["ATK-0001"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const out = runOutput(r);
  assert.equal(out.outcome, "demonstrated");
  assert.equal(out.results[0]?.id, "ATK-0001");
  assert.equal(out.results[0]?.status, "demonstrated");

  const entry = readRegistry(root).attacks[0];
  assert.equal(entry?.status, "demonstrated");
  assert.equal(entry?.rounds, 0);
});

test("run：直した版に差し替えると fixed（終了コード 0）。穴に戻すと回帰（demonstrated と regressed）", () => {
  const root = setupAttackProject("double-charge");
  recordAttack(root, stageAttack(root, "double-charge", "double-charge"));
  assert.equal(runAttack(root, ["ATK-0001"]).status, 1);

  applyVariant(root, "double-charge", "fixed");
  const fixed = runAttack(root, ["ATK-0001"]);
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  assert.equal(runOutput(fixed).results[0]?.status, "fixed");
  assert.equal(readRegistry(root).attacks[0]?.status, "fixed");

  applyVariant(root, "double-charge", "vulnerable");
  const back = runAttack(root, ["ATK-0001"]);
  assert.equal(back.status, 1);
  const entry = readRegistry(root).attacks[0];
  assert.equal(entry?.status, "demonstrated");
  assert.equal(entry?.regressed, true);
});

test("run：sql-via-variable と missing-authz も、穴のある版は demonstrated、直した版は fixed", () => {
  const cases: [string, string, string][] = [
    ["sql-via-variable", "db_write", "src/db/users.ts"],
    ["missing-authz", "auth", "src/orders/update.ts"],
  ];
  for (const [name, category, target] of cases) {
    const root = setupAttackProject(name);
    assert.equal(recordAttack(root, stageAttack(root, name, name), { category, target: [target] }).status, 0, name);
    assert.equal(runAttack(root, ["ATK-0001"]).status, 1, `${name}：穴あり`);

    applyVariant(root, name, "fixed");
    assert.equal(runAttack(root, ["ATK-0001"]).status, 0, `${name}：直した版`);
  }
});

test("run：壊れた見本は inconclusive（終了コード 4）。理由は読み込み・baseline・assertion 以外の例外", () => {
  const root = setupAttackProject("double-charge");
  recordAttack(root, stageSample(root, "broken-syntax", "broken-syntax"));
  recordAttack(root, stageSample(root, "broken-baseline", "broken-baseline"));
  recordAttack(root, stageSample(root, "broken-type", "broken-type"));

  const r = runAttack(root);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  const reasons = new Map(runOutput(r).results.map((x) => [x.id, x.reason]));
  assert.equal(reasons.get("ATK-0001"), "load-error");
  assert.equal(reasons.get("ATK-0002"), "baseline-failed");
  assert.equal(reasons.get("ATK-0003"), "non-assertion");
  assert.ok(readRegistry(root).attacks.every((e) => e.status === "inconclusive"));
});

test("run：制限時間を超えたら inconclusive（理由 timeout）", () => {
  const root = setupAttackProject("double-charge");
  recordAttack(root, stageSample(root, "infinite-loop", "infinite-loop"));
  const r = runAttack(root, [], { TORUS_ATTACK_TIMEOUT_MS: "500" });
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.equal(runOutput(r).results[0]?.reason, "timeout");
});

test("run：防御されていて、一度も失敗を見ていない攻撃は inconclusive（理由 never-failed）。--expect-defended なら fixed で登録", () => {
  const root = setupAttackProject("double-charge", "fixed");
  recordAttack(root, stageAttack(root, "double-charge", "double-charge"));
  const r = runAttack(root, ["ATK-0001"]);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.equal(runOutput(r).results[0]?.reason, "never-failed");

  const expected = setupAttackProject("double-charge", "fixed");
  const rec = recordAttack(expected, stageAttack(expected, "double-charge", "double-charge"), { expectDefended: true });
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(readRegistry(expected).attacks[0]?.status, "fixed");
  assert.equal(runAttack(expected, ["ATK-0001"]).status, 0);
});

test("run：NODE_ENV=production の親からは実行しない（終了コード 3）。TORUS_ATTACK=1 が親にあるときも同じ", () => {
  const root = setupAttackProject("double-charge");
  recordAttack(root, stageAttack(root, "double-charge", "double-charge"));
  assert.equal(runAttack(root, ["ATK-0001"], { NODE_ENV: "production" }).status, 3);
  assert.equal(runAttack(root, ["ATK-0001"], { TORUS_ATTACK: "1" }).status, 3);
  const entry = readRegistry(root).attacks[0];
  assert.equal(entry?.status, "registered", "拒んだのに状態が変わった");
  assert.equal(entry?.lastRun, null);
});

test("TORUS_ATTACK_DISABLE=1：何もせず、注意の1行を出して終了コード 0", () => {
  const root = setupAttackProject("double-charge");
  recordAttack(root, stageAttack(root, "double-charge", "double-charge"));
  const r = runAttack(root, ["ATK-0001"], { TORUS_ATTACK_DISABLE: "1" });
  assert.equal(r.status, 0);
  assert.equal((r.stdout + r.stderr).trim().split("\n").length, 1);
  assert.equal(readRegistry(root).attacks[0]?.status, "registered");
});

test("attackMode: off でも、明示の torus attack run は動く", () => {
  const root = setupAttackProject("double-charge");
  recordAttack(root, stageAttack(root, "double-charge", "double-charge"));
  setAttackMode(root, "off");
  assert.equal(runAttack(root, ["ATK-0001"]).status, 1);
});

// ---- status・waive ------------------------------------------------------------

test("status：登録簿の一覧を出す（終了コード 0）。登録簿が壊れていれば 2", () => {
  const root = setupAttackProject("double-charge");
  recordAttack(root, stageAttack(root, "double-charge", "double-charge"));
  const r = runCli(["attack", "status", "--project", root], { cwd: root });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes("ATK-0001"));
  assert.ok(r.stdout.includes("registered"));

  write(root, ".torus/attacks/registry.json", "{ 壊れている");
  assert.equal(runCli(["attack", "status", "--project", root], { cwd: root }).status, 2);
});

test("waive：理由を添えた人の判断だけ受け付け、waived にする。以後の run では実行しない", () => {
  const root = setupAttackProject("double-charge");
  recordAttack(root, stageAttack(root, "double-charge", "double-charge"));
  assert.equal(runAttack(root, ["ATK-0001"]).status, 1);

  const reason = "期限まで受け入れる（試験用）";
  const w = runCli(["attack", "waive", "ATK-0001", "--reason", reason, "--project", root], { cwd: root });
  assert.equal(w.status, 0, w.stderr);
  const entry = readRegistry(root).attacks[0];
  assert.equal(entry?.status, "waived");
  assert.ok(JSON.stringify(entry?.waived).includes(reason), "理由が残っていない");

  assert.equal(runAttack(root).status, 0, "waived が実行された");
});

test("waive：理由がない・ID がなければ終了コード 2", () => {
  const root = setupAttackProject("double-charge");
  recordAttack(root, stageAttack(root, "double-charge", "double-charge"));
  assert.equal(runCli(["attack", "waive", "ATK-0001", "--project", root], { cwd: root }).status, 2);
  assert.equal(runCli(["attack", "waive", "ATK-9999", "--reason", "x", "--project", root], { cwd: root }).status, 2);
  assert.equal(readRegistry(root).attacks[0]?.status, "registered");
});
