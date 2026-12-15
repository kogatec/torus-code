import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  ATTACK_LIMITS,
  MAX_ATTACK_BLOCKS,
  attackStop,
  buildEnv,
  checkRunEnvironment,
  classify,
  parseResults,
  readRegistry,
  refusalFor,
  runAttack,
  safeTestPath,
  timeoutMsFrom,
  transition,
  lintAttackSource,
  RUNNERS,
  writeRegistry,
  type AttackEntry,
  type AttackStopTarget,
} from "../src/core/attack/index.ts";
import { projectPaths } from "../src/core/paths.ts";
import { readMeta, writeMeta } from "../src/core/session.ts";
import { git, runCli, runHookProc, tmpDir, write } from "./helpers.ts";

const DIR = ".torus/attacks/tests";

function entry(testFile: string, over: Partial<AttackEntry> = {}): AttackEntry {
  return {
    id: "ATK-0001", title: "t", category: "payment", language: "typescript", testFile, targets: ["src/a.ts"], scenario: "s", fix: "f",
    status: "registered", rounds: 0, regressed: false, createdAt: "2026-12-03T00:00:00.000Z", lastRun: null, waived: null, ...over,
  };
}

const PRODUCT = "export function ok(): boolean { return true; }\nexport function leak(): string { return 'secret'; }\n";

function project(testBody: string, name = "x.test.ts"): { root: string; paths: ReturnType<typeof projectPaths>; e: AttackEntry } {
  const root = tmpDir();
  write(root, "src/a.ts", PRODUCT);
  write(root, `${DIR}/${name}`, testBody);
  return { root, paths: projectPaths(root), e: entry(`${DIR}/${name}`) };
}

const HEAD = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { ok, leak } from "../../../src/a.ts";\n';

test("判定（TAP）：baseline が通り attack が assert で落ちれば exploited", async () => {
  const p = project(HEAD + 'test("baseline: ok", () => { assert.equal(ok(), true); });\ntest("attack: no leak", () => { assert.notEqual(leak(), "secret", "漏れた"); });\n');
  const r = await runAttack(p.e, p.paths);
  assert.deepEqual([r.outcome, r.reason], ["exploited", null]);
  assert.deepEqual(r.results.map((x) => [x.name, x.passed, x.assertionFailure]), [["baseline: ok", true, false], ["attack: no leak", false, true]]);
});

test("判定：attack も通れば defended", async () => {
  const p = project(HEAD + 'test("baseline: ok", () => { assert.equal(ok(), true); });\ntest("attack: x", () => { assert.equal(ok(), true); });\n');
  assert.equal((await runAttack(p.e, p.paths)).outcome, "defended");
});

test("判定：壊れたテストは穴の実証にならない（inconclusive と理由）", async () => {
  const cases: [string, string, string][] = [
    ["構文エラー", 'test("baseline: x", => {\n', "load-error"],
    ["import の失敗", 'import { z } from "./none.ts";\nimport { test } from "node:test";\ntest("baseline: x", () => {});\ntest("attack: y", () => {});\n', "load-error"],
    ["baseline が失敗", HEAD + 'test("baseline: bad", () => { assert.equal(1, 2); });\ntest("attack: y", () => { assert.equal(1, 2); });\n', "baseline-failed"],
    ["attack が TypeError", HEAD + 'test("baseline: ok", () => {});\ntest("attack: y", () => { (undefined as any).foo(); });\n', "non-assertion"],
    ["attack がない", HEAD + 'test("baseline: ok", () => {});\n', "no-tests"],
    ["baseline がない", HEAD + 'test("attack: y", () => { assert.equal(1, 2); });\n', "no-tests"],
  ];
  for (const [label, body, reason] of cases) {
    const p = project(body);
    const r = await runAttack(p.e, p.paths);
    assert.deepEqual([r.outcome, r.reason], ["inconclusive", reason], label);
  }
});

test("判定：assert の失敗と TypeError が混ざっても、assert の失敗があれば exploited", async () => {
  const p = project(HEAD + 'test("baseline: ok", () => {});\ntest("attack: a", () => { assert.equal(1, 2); });\ntest("attack: b", () => { (undefined as any).foo(); });\n');
  assert.equal((await runAttack(p.e, p.paths)).outcome, "exploited");
});

test("時間切れ：TORUS_ATTACK_TIMEOUT_MS で短くでき、プロセスグループごと止める", async () => {
  const p = project('import { test } from "node:test";\ntest("baseline: x", () => {});\ntest("attack: loop", () => { for (;;) { /* 終わらない */ } });\n');
  const started = Date.now();
  const r = await runAttack(p.e, p.paths, { env: { ...process.env, TORUS_ATTACK_TIMEOUT_MS: "800" } });
  assert.deepEqual([r.outcome, r.reason], ["inconclusive", "timeout"]);
  assert.ok(Date.now() - started < 15000);
});

test("実行環境：本番らしい環境変数と入れ子の実行を拒む", () => {
  assert.equal(checkRunEnvironment({}), null);
  assert.equal(checkRunEnvironment({ NODE_ENV: "test" }), null);
  for (const name of ["NODE_ENV", "APP_ENV", "ENV", "RAILS_ENV", "FLASK_ENV", "TORUS_ENV"]) {
    assert.equal(checkRunEnvironment({ [name]: "production" }), "prod", name);
    assert.equal(checkRunEnvironment({ [name]: "PROD" }), "prod", name);
  }
  assert.equal(checkRunEnvironment({ TORUS_ATTACK: "1" }), "nested");
});

test("環境変数は許可リスト：秘密・接続先・トークンは試験に渡らない", () => {
  // 値は実行時に作る（コードに秘密らしい文字列を書かない）
  const secret = randomUUID();
  const parent = {
    PATH: "/usr/bin", LANG: "ja_JP.UTF-8", LC_ALL: "C", TZ: "UTC", HOME: "/home/real",
    API_KEY: secret, DATABASE_URL: `db-${secret}`, AWS_SECRET_ACCESS_KEY: secret, GITHUB_TOKEN: secret, NODE_OPTIONS: "--inspect", HTTP_PROXY: "http://real:1",
  } as NodeJS.ProcessEnv;
  const env = buildEnv(parent, "/tmp/x");
  assert.deepEqual(Object.keys(env).sort(), ["ALL_PROXY", "CI", "DOTENV_CONFIG_PATH", "HOME", "HTTPS_PROXY", "HTTP_PROXY", "LANG", "LC_ALL", "NODE_ENV", "NO_PROXY", "PATH", "TMPDIR", "TORUS_ATTACK", "TZ"]);
  assert.equal(env.HOME, "/tmp/x");
  assert.equal(env.TMPDIR, "/tmp/x");
  assert.equal(env.NODE_ENV, "test");
  assert.equal(env.TORUS_ATTACK, "1");
  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:9");
  assert.equal(JSON.stringify(env).includes(secret), false);
});

test("TORUS_ATTACK だけは試験の中から見える（実行して確かめる）", async () => {
  const p = project(HEAD + 'test("baseline: env", () => { assert.equal(process.env.TORUS_ATTACK, "1"); });\ntest("attack: env", () => { assert.equal(process.env.TORUS_ATTACK, "1"); });\n');
  assert.equal((await runAttack(p.e, p.paths, { env: { ...process.env, API_KEY: "x" } })).outcome, "defended");
});

test("実行の前後で作業フォルダが変わったら tampered（permission を使わないとき）", async () => {
  const root = tmpDir();
  git(root, "init", "-q");
  write(root, "src/a.ts", PRODUCT);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  // lint は fs["writeFileSync"]( のような書き方を見逃す（lint は完全ではない）。だから tampered の検査が要る
  const body = HEAD + 'import fs from "node:fs";\ntest("baseline: ok", () => { assert.equal(ok(), true); });\ntest("attack: x", () => { fs["writeFileSync"](import.meta.dirname + "/../../../src/a.ts", "// tampered"); assert.equal(1, 2); });\n';
  write(root, `${DIR}/t.test.ts`, body);
  const r = await runAttack(entry(`${DIR}/t.test.ts`), projectPaths(root), { sandbox: false });
  assert.deepEqual([r.outcome, r.reason], ["inconclusive", "tampered"]);
  assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), "// tampered");
});

test("permission を使うとき、プロジェクトへの書き込みは拒否される", async () => {
  const root = tmpDir();
  git(root, "init", "-q");
  write(root, "src/a.ts", PRODUCT);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  const body = HEAD + 'import fs from "node:fs";\ntest("baseline: ok", () => { assert.equal(ok(), true); });\ntest("attack: x", () => { fs["writeFileSync"](import.meta.dirname + "/../../../src/a.ts", "// tampered"); });\n';
  write(root, `${DIR}/t.test.ts`, body);
  const r = await runAttack(entry(`${DIR}/t.test.ts`), projectPaths(root));
  assert.equal(fs.readFileSync(path.join(root, "src/a.ts"), "utf8"), PRODUCT);
  assert.notEqual(r.outcome, "exploited");
});

test("TAP の解釈：診断の code で assert の失敗と、そうでない失敗を分ける", () => {
  const tap = [
    "TAP version 13", "# Subtest: baseline: a", "ok 1 - baseline: a", "  ---", "  type: 'test'", "  ...",
    "# Subtest: attack: b", "not ok 2 - attack: b", "  ---", "  error: |-", "    code: 'ERR_ASSERTION'", "  code: 'ERR_TEST_FAILURE'", "  name: 'TypeError'", "  ...",
    "not ok 3 - attack: c", "  ---", "  code: 'ERR_ASSERTION'", "  ...", "ok 4 - attack: d # SKIP", "1..4",
  ].join("\n");
  const { results } = parseResults("tap", tap, "x.test.ts");
  // 診断の中の（字下げの深い）code 行は数えない
  assert.deepEqual(results.map((r) => [r.name, r.passed, r.assertionFailure]), [["baseline: a", true, false], ["attack: b", false, false], ["attack: c", false, true], ["attack: d", false, false]]);
  assert.equal(results[3].skipped, true);
  assert.equal(parseResults("tap", "not ok 1 - x.test.ts\n  ---\n  code: 'ERR_MODULE_NOT_FOUND'\n  ...", "x.test.ts").loadError, true);
});

test("junit の解釈（pytest）：failure の message が assert か AssertionError なら assert の失敗", () => {
  const xml = [
    '<testsuite><testcase classname="m" name="test_baseline_a"/>',
    '<testcase classname="m" name="test_attack_b"><failure message="assert 1 == 2">x</failure></testcase>',
    '<testcase classname="m" name="test_attack_c"><failure message="TypeError: x">x</failure></testcase>',
    "</testsuite>",
  ].join("");
  const parsed = parseResults("junit", xml);
  assert.deepEqual(parsed.results.map((r) => [r.name, r.passed, r.assertionFailure]), [["test_baseline_a", true, false], ["test_attack_b", false, true], ["test_attack_c", false, false]]);
  assert.deepEqual(classify(parsed, "junit", 1), { outcome: "exploited", reason: null });
  assert.equal(classify({ results: [], loadError: false, planned: null, topLevel: 0 }, "junit", 2).reason, "load-error");
});

test("置き場所の検査：ルートがシンボリックリンクでも内側と判定する（macOS の /var → /private/var の再現）", () => {
  const real = tmpDir();
  write(real, `${DIR}/a.test.ts`, "x");
  const link = path.join(tmpDir(), "link-root");
  fs.symlinkSync(real, link);
  assert.equal(safeTestPath(link, `${DIR}/a.test.ts`), path.join(fs.realpathSync(real), DIR, "a.test.ts"));
  assert.equal(refusalFor(projectPaths(link), entry(`${DIR}/a.test.ts`)), null);
});

test("置き場所の検査：外側・..・シンボリックリンクのテストは拒否", () => {
  const root = tmpDir();
  write(root, "src/evil.test.ts", "x");
  write(root, `${DIR}/ok.test.ts`, "x");
  fs.symlinkSync(path.join(root, "src/evil.test.ts"), path.join(root, DIR, "link.test.ts"));
  for (const f of ["src/evil.test.ts", `${DIR}/../../../src/evil.test.ts`, `${DIR}/link.test.ts`, `${DIR}/nope.test.ts`, "/etc/hosts"]) {
    assert.throws(() => safeTestPath(root, f), /\.torus\/attacks\/tests/, f);
  }
});

function registerCli(root: string, file: string, extra: string[] = []) {
  const args = ["attack", "record", "--file", file, "--title", "t", "--category", "auth", "--target", "src/a.ts", "--scenario", "s", "--fix", "f", ...extra];
  return runCli(args, { cwd: root });
}

function configured(): string {
  const root = tmpDir();
  runCli(["init", "--primary", "security-resilience", "--phase", "production"], { cwd: root });
  write(root, "src/a.ts", PRODUCT);
  return root;
}

const GOOD = HEAD + 'test("baseline: ok", () => { assert.equal(ok(), true); });\ntest("attack: x", () => { assert.equal(ok(), true); });\n';

test("record：ルートがシンボリックリンクでも登録でき、登録簿のパスは内側の相対パス", () => {
  const real = configured();
  const link = path.join(tmpDir(), "link-root");
  fs.symlinkSync(real, link);
  write(real, `${DIR}/one.test.ts`, GOOD);
  const r = registerCli(link, `${DIR}/one.test.ts`);
  assert.equal(r.status, 0, r.stderr);
  const reg = readRegistry(projectPaths(real));
  assert.equal(reg.attacks[0].testFile, `${DIR}/ATK-0001-one.test.ts`);
  assert.equal(fs.existsSync(path.join(real, reg.attacks[0].testFile)), true);
  const run = runCli(["attack", "run", "--json"], { cwd: link });
  assert.equal(run.status, 4, run.stderr + run.stdout); // 一度も失敗を見ていない（never-failed）
});

test("record：置き場所の外・シンボリックリンク・名前の違反は終了コード 3", () => {
  const root = configured();
  write(root, "src/out.test.ts", GOOD);
  write(root, `${DIR}/Bad_Name.test.ts`, GOOD);
  write(root, "src/real.test.ts", GOOD);
  fs.symlinkSync(path.join(root, "src/real.test.ts"), path.join(root, DIR, "link.test.ts"));
  for (const f of ["src/out.test.ts", `${DIR}/../../../src/out.test.ts`, `${DIR}/link.test.ts`, `${DIR}/Bad_Name.test.ts`]) {
    assert.equal(registerCli(root, f).status, 3, f);
  }
  assert.equal(registerCli(root, `${DIR}/missing.test.ts`).status, 3);
  assert.equal(readRegistry(projectPaths(root)).attacks.length, 0);
});

test("上限：1回の登録は5本まで（6本目は終了コード 3）。実行すれば数え直す", () => {
  const root = configured();
  for (let i = 1; i <= 6; i++) write(root, `${DIR}/t${i}.test.ts`, GOOD);
  for (let i = 1; i <= ATTACK_LIMITS.maxTestsPerRound; i++) assert.equal(registerCli(root, `${DIR}/t${i}.test.ts`).status, 0, `${i} 本目`);
  const sixth = registerCli(root, `${DIR}/t6.test.ts`);
  assert.equal(sixth.status, 3);
  assert.equal(fs.existsSync(path.join(root, DIR, "t6.test.ts")), true);
  runCli(["attack", "run"], { cwd: root });
  assert.equal(registerCli(root, `${DIR}/t6.test.ts`).status, 0);
});

test("上限：有効な攻撃は全体で50件まで（waived は数えない）", () => {
  const root = configured();
  const paths = projectPaths(root);
  const ran = { at: "x", outcome: "defended" as const, reason: null, ms: 1 };
  const attacks = Array.from({ length: ATTACK_LIMITS.maxActive }, (_, i) => entry(`${DIR}/ATK-${i}-x.test.ts`, { id: `ATK-${String(i + 1).padStart(4, "0")}`, status: "fixed", lastRun: ran }));
  writeRegistry(paths, { version: 1, nextId: 51, attacks });
  write(root, `${DIR}/new.test.ts`, GOOD);
  assert.equal(registerCli(root, `${DIR}/new.test.ts`).status, 3);
  attacks[0] = { ...attacks[0], status: "waived", waived: { reason: "r", at: "x" } };
  writeRegistry(paths, { version: 1, nextId: 51, attacks });
  assert.equal(registerCli(root, `${DIR}/new.test.ts`).status, 0);
});

function stopTarget(root: string, attackMode: "auto" | "enabled" | "off" = "auto", files = ["src/payment/charge.ts"]): AttackStopTarget {
  return {
    paths: projectPaths(root),
    compiled: { profile: { attackMode } },
    states: files.map((file) => ({ file, existedAtStart: false, firstBaseline: [], lastBaseline: [], blockedCounts: {}, changedLines: 1, contextShown: false })),
  };
}

test("Stop：同じ攻撃で止めるのは MAX_ATTACK_BLOCKS 回まで。rounds が上限か waived なら止めない", () => {
  const root = tmpDir();
  write(root, "src/payment/charge.ts", "export const a = 1;\n");
  const paths = projectPaths(root);
  const demo = entry(`${DIR}/ATK-0001-x.test.ts`, { status: "demonstrated" });
  writeRegistry(paths, { version: 1, nextId: 2, attacks: [demo] });
  const target = stopTarget(root);
  for (let i = 0; i < MAX_ATTACK_BLOCKS; i++) assert.match(attackStop([target], "s1", true).unfixed ?? "", /ATK-0001/);
  assert.equal(attackStop([target], "s1", true).unfixed, null);
  // rounds が上限
  writeRegistry(paths, { version: 1, nextId: 2, attacks: [{ ...demo, rounds: ATTACK_LIMITS.maxFixRounds }] });
  assert.equal(attackStop([target], "s2", true).unfixed, null);
  writeRegistry(paths, { version: 1, nextId: 2, attacks: [{ ...demo, status: "waived", waived: { reason: "r", at: "x" } }] });
  assert.equal(attackStop([target], "s3", true).unfixed, null);
});

test("Stop：セッションのラウンドは3まで（依頼と停止の合計）", () => {
  const root = tmpDir();
  write(root, "src/payment/charge.ts", "export const a = 1;\n");
  const paths = projectPaths(root);
  writeRegistry(paths, { version: 1, nextId: 2, attacks: [entry(`${DIR}/a.test.ts`, { status: "demonstrated" })] });
  writeMeta(paths, "r1", { ...readMeta(paths, "r1"), attackRounds: ATTACK_LIMITS.maxRounds });
  const target = stopTarget(root);
  assert.deepEqual(attackStop([target], "r1"), { unfixed: null, request: null });
  writeMeta(paths, "r2", { ...readMeta(paths, "r2"), attackRounds: ATTACK_LIMITS.maxRounds - 1 });
  assert.notEqual(attackStop([target], "r2").unfixed, null);
  assert.equal(readMeta(paths, "r2").attackRounds, ATTACK_LIMITS.maxRounds);
  assert.equal(attackStop([target], "r2").unfixed, null);
});

test("Stop：依頼は1回だけ。off・環境変数での無効化・TORUS_ATTACK=1 では出ない", () => {
  const root = tmpDir();
  write(root, "src/payment/charge.ts", "export const a = 1;\n");
  const target = stopTarget(root);
  const first = attackStop([target], "q1", false, {});
  assert.match(first.request ?? "", /torus-code:torus-attacker/);
  assert.equal(attackStop([target], "q1", false, {}).request, null);
  assert.equal(attackStop([stopTarget(root, "off")], "q2", false, {}).request, null);
  assert.equal(attackStop([target], "q3", false, { TORUS_ATTACK_DISABLE: "1" }).request, null);
  assert.equal(attackStop([target], "q4", false, { TORUS_ATTACK: "1" }).request, null);
  assert.match(attackStop([stopTarget(root, "enabled", ["src/plain.ts"])], "q5", false, {}).request ?? "", /torus-attacker/);
});

// ---- 安全装置の穴をふさぐ（判定できないときは通さない。ただし上限つき） ----

const okTap = (extra: string[] = []): string =>
  ["TAP version 13", "ok 1 - baseline: a", "ok 2 - attack: b", ...extra, "1..2"].join("\n");

test("A：失敗がないのに終了コードが 0 でない・シグナルで死んだ（null）なら abnormal-exit", () => {
  const parsed = parseResults("tap", okTap(), "x.test.ts");
  assert.deepEqual(classify(parsed, "tap", 0), { outcome: "defended", reason: null });
  assert.equal(classify(parsed, "tap", 1).reason, "abnormal-exit");
  assert.equal(classify(parsed, "tap", null).reason, "abnormal-exit");
  // 失敗があれば、これまでどおり穴の実証（終了コードは 1 になる）
  const failed = parseResults("tap", ["ok 1 - baseline: a", "not ok 2 - attack: b", "  ---", "  code: 'ERR_ASSERTION'", "  ...", "1..2"].join("\n"), "x.test.ts");
  assert.equal(classify(failed, "tap", 1).outcome, "exploited");
});

test("A：TAP の計画行（1..N）と結果の件数が合わない・計画行がなければ incomplete-report", () => {
  assert.equal(classify(parseResults("tap", "ok 1 - baseline: a\nok 2 - attack: b\n1..3", "x"), "tap", 0).reason, "incomplete-report");
  assert.equal(classify(parseResults("tap", "ok 1 - baseline: a\nok 2 - attack: b", "x"), "tap", 0).reason, "incomplete-report");
  assert.equal(classify(parseResults("tap", okTap(), "x"), "tap", 0).outcome, "defended");
});

test("A：attack が SKIP・TODO（node）、skipped・xfail（pytest）なら skipped-attack", () => {
  const tap = ["ok 1 - baseline: a", "ok 2 - attack: b # SKIP", "1..2"].join("\n");
  assert.equal(classify(parseResults("tap", tap, "x"), "tap", 0).reason, "skipped-attack");
  const todo = ["ok 1 - baseline: a", "not ok 2 - attack: b # TODO", "1..2"].join("\n");
  assert.equal(classify(parseResults("tap", todo, "x"), "tap", 1).reason, "skipped-attack");
  const xml = '<testsuite><testcase name="test_baseline_a"/><testcase name="test_attack_b"><skipped type="pytest.xfail"/></testcase></testsuite>';
  assert.equal(classify(parseResults("junit", xml), "junit", 0).reason, "skipped-attack");
});

test("A：lint は process.exit・skip・xfail などを拒否する", () => {
  const forced = ["process.exit(0)", "process.exitCode = 0", "sys.exit(0)", "os._exit(0)"];
  for (const src of forced) assert.deepEqual([...new Set(lintAttackSource(src).map((i) => i.code))], ["forced-exit"], src);
  const skips = ['test.skip("x", () => {})', 't.todo("x")', 'test("x", { skip: true }, () => {})', "@pytest.mark.skip", "@pytest.mark.xfail", 'pytest.skip("x")', "describe.only(1)"];
  for (const src of skips) assert.ok(lintAttackSource(src).some((i) => i.code === "skip-test"), src);
});

test("B：実証済みの攻撃は、再実行が判定不能でも demonstrated のまま（理由は lastRun に残す）。fixed に進めるのは defended だけ", () => {
  const demo = entry(`${DIR}/a.test.ts`, { status: "demonstrated", rounds: 1 });
  for (const reason of ["timeout", "load-error", "tampered", "budget", "test-modified", "abnormal-exit"] as const) {
    const next = transition(demo, { outcome: "inconclusive", reason, ms: 1, at: "x" });
    assert.deepEqual([next.status, next.rounds, next.lastRun?.reason], ["demonstrated", 1, reason], reason);
  }
  assert.equal(transition(demo, { outcome: "defended", reason: null, ms: 1, at: "x" }).status, "fixed");
});

test("C：登録時の sha256 と食い違えば、実行せず test-modified", async () => {
  const p = project(HEAD + 'test("baseline: ok", () => {});\ntest("attack: x", () => { assert.equal(1, 2); });\n');
  const sha = (await import("node:crypto")).createHash("sha256").update(fs.readFileSync(path.join(p.root, p.e.testFile))).digest("hex");
  assert.equal((await runAttack({ ...p.e, testSha256: sha }, p.paths)).outcome, "exploited");
  const r = await runAttack({ ...p.e, testSha256: "0".repeat(64) }, p.paths);
  assert.deepEqual([r.outcome, r.reason], ["inconclusive", "test-modified"]);
});

test("C：record は sha256 を持たせ、書き換えると test-modified（実証済みなら demonstrated のまま）。record --replace で作り直せる", () => {
  const root = configured();
  const failing = HEAD + 'test("baseline: ok", () => { assert.equal(ok(), true); });\ntest("attack: x", () => { assert.equal(leak(), "no", "漏れた"); });\n';
  write(root, `${DIR}/one.test.ts`, failing);
  assert.equal(registerCli(root, `${DIR}/one.test.ts`).status, 0);
  const paths = projectPaths(root);
  assert.match(readRegistry(paths).attacks[0].testSha256 ?? "", /^[0-9a-f]{64}$/);
  assert.equal(runCli(["attack", "run"], { cwd: root }).status, 1);
  // Bash などで書き換えられた（防御されたことにする）
  const file = path.join(root, readRegistry(paths).attacks[0].testFile);
  fs.writeFileSync(file, HEAD + 'test("baseline: ok", () => {});\ntest("attack: x", () => {});\n');
  const again = runCli(["attack", "run", "--json"], { cwd: root });
  assert.equal(again.status, 1, again.stdout);
  const reg = readRegistry(paths).attacks[0];
  assert.deepEqual([reg.status, reg.lastRun?.reason], ["demonstrated", "test-modified"]);
  // 意図して作り直す：ATK- で始まらない名前の下書き → --replace
  write(root, `${DIR}/two.test.ts`, failing);
  const rep = registerCli(root, `${DIR}/two.test.ts`, ["--replace", "ATK-0001"]);
  assert.equal(rep.status, 0, rep.stderr);
  const after = readRegistry(paths);
  assert.equal(after.attacks.length, 1);
  // 実証済みで未修正の攻撃は、置き換えても実証済みのまま（新しいテストが一度破れるまでは、防御されても修正済みにしない）
  assert.deepEqual(
    [after.attacks[0].status, after.attacks[0].wasDemonstrated, after.attacks[0].unprovenReplacement, after.attacks[0].testFile],
    ["demonstrated", true, true, `${DIR}/ATK-0001-two.test.ts`],
  );
  assert.equal(fs.existsSync(file), false);
  write(root, `${DIR}/three.test.ts`, failing);
  assert.equal(registerCli(root, `${DIR}/three.test.ts`, ["--replace", "ATK-9999"]).status, 2);
});

test("C：PreToolUse は登録簿と登録済みの攻撃テストへの書き込みを拒み、下書きは通す", () => {
  const root = configured();
  const input = (tool: string, file: string, key = "file_path") => ({ session_id: "g1", cwd: root, tool_name: tool, tool_input: { [key]: path.join(root, file) } });
  for (const [tool, file] of [["Write", ".torus/attacks/registry.json"], ["Edit", `${DIR}/ATK-0001-x.test.ts`], ["MultiEdit", `${DIR}/ATK-0002_y_test.py`]] as const) {
    const r = runHookProc("pre-tool-use", input(tool, file), root);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny", file);
  }
  const nb = runHookProc("pre-tool-use", input("NotebookEdit", ".torus/attacks/registry.json", "notebook_path"), root);
  assert.equal(JSON.parse(nb.stdout).hookSpecificOutput.permissionDecision, "deny");
  const draft = runHookProc("pre-tool-use", input("Write", `${DIR}/draft.test.ts`), root);
  assert.doesNotMatch(draft.stdout, /deny/);
  assert.equal(draft.status, 0);
});

test("C：登録簿が壊れていると、Stop は黙って通さず、セッションごとに1回だけ止めて知らせる", () => {
  const root = tmpDir();
  write(root, ".torus/attacks/registry.json", "{ broken");
  const target = stopTarget(root);
  const first = attackStop([target], "b1", false, {});
  assert.match(first.unfixed ?? "", /registry\.json/);
  assert.equal(attackStop([target], "b1", false, {}).unfixed, null);
  assert.match(fs.readFileSync(path.join(root, ".torus/cache/hook-errors.log"), "utf8"), /attack-stop/);
  assert.match(attackStop([target], "b2", true, {}).unfixed ?? "", /registry\.json/);
});

test("D：python は隔離がないので、TORUS_ATTACK_ALLOW_UNSANDBOXED=1 でなければ実行しない（no-sandbox）。pytest は設定に左右されない引数", async () => {
  const root = tmpDir();
  write(root, `${DIR}/x_test.py`, "def test_baseline_a():\n    pass\ndef test_attack_b():\n    pass\n");
  const e = entry(`${DIR}/x_test.py`, { language: "python" });
  const r = await runAttack(e, projectPaths(root), { env: { ...process.env, TORUS_ATTACK_ALLOW_UNSANDBOXED: "" } });
  assert.deepEqual([r.outcome, r.reason], ["inconclusive", "no-sandbox"]);
  const args = RUNNERS.python?.args({ testFile: "/p/tests/x_test.py", root: "/p", tmp: "/t", report: "/t/r.xml", permission: false }) ?? [];
  for (const need of ["-I", "-B", "/dev/null", "addopts=", "--rootdir=/p/tests", "--confcutdir=/p/tests", "no:cacheprovider"]) assert.ok(args.includes(need), need);
});

test("E：作業ディレクトリは新しい一時ディレクトリ。DOTENV_CONFIG_PATH は存在しないファイルを指す", async () => {
  const body = HEAD + 'test("baseline: cwd", () => { assert.ok(process.cwd().includes("torus-attack-")); });\ntest("attack: cwd", () => { assert.ok(!process.cwd().includes("src")); });\n';
  const p = project(body);
  assert.equal((await runAttack(p.e, p.paths)).outcome, "defended");
  const env = buildEnv({}, "/tmp/x");
  assert.equal(env.DOTENV_CONFIG_PATH, "/tmp/x/no-such.env");
});

test("E：置き場所の中のすべてのファイルに lint をかける（登録していない補助ファイルも）", () => {
  const p = project(HEAD + 'test("baseline: ok", () => {});\ntest("attack: x", () => {});\n');
  assert.equal(refusalFor(p.paths, p.e), null);
  write(p.root, `${DIR}/helper.ts`, 'import cp from "node:child_process";\nexport const x = cp;\n');
  assert.match(refusalFor(p.paths, p.e) ?? "", /helper\.ts/);
});

test("F：TORUS_ATTACK_TIMEOUT_MS は1本の上限（20秒）を超えない", () => {
  const limit = ATTACK_LIMITS.perTestTimeoutSec * 1000;
  assert.equal(timeoutMsFrom({ TORUS_ATTACK_TIMEOUT_MS: "999999999" }, undefined), limit);
  assert.equal(timeoutMsFrom({ TORUS_ATTACK_TIMEOUT_MS: "500" }, undefined), 500);
  assert.equal(timeoutMsFrom({}, undefined), limit);
  assert.equal(timeoutMsFrom({}, 10 * limit), limit);
});
