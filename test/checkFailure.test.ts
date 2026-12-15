import assert from "node:assert/strict";
import type { SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parseScanOutput, scanFailure } from "../src/core/scan.ts";
import { t } from "../src/core/i18n.ts";
import { check } from "../src/core/checker.ts";
import { loadCompiled } from "../src/core/resolve.ts";
import type { ProjectPaths } from "../src/core/paths.ts";
import { breakCompiledRule, CLEAN_CODE, git, runHookProc, setupProject, SQL_VIOLATION, write, type RunResult, type TestProject } from "./helpers.ts";

/** ast-grep の実行の結果（試験で必要な項目だけ変える） */
function spawnResult(over: Partial<SpawnSyncReturns<string>>): SpawnSyncReturns<string> {
  return { pid: 1, output: [], stdout: "", stderr: "", status: 0, signal: null, ...over };
}

function errnoError(message: string, code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

test("ast-grep が時間切れで止められたら、待った秒数を添えて知らせる", () => {
  const run = spawnResult({ error: errnoError("spawnSync ast-grep ETIMEDOUT", "ETIMEDOUT"), status: null, signal: "SIGTERM" });
  assert.equal(scanFailure(run, 15_000), t("checker.err.timeout", { seconds: "15" }));
});

test("ast-grep を起動できなければ、その理由を返す", () => {
  const run = spawnResult({ error: errnoError("spawnSync ast-grep ENOENT", "ENOENT"), status: null });
  assert.equal(scanFailure(run, 1000), t("checker.err.spawn", { message: "spawnSync ast-grep ENOENT" }));
});

test("終了コード 0 と 1 は最後まで動いた扱い。それ以外と、シグナルでの停止は失敗", () => {
  assert.equal(scanFailure(spawnResult({ status: 0 }), 1000), null);
  assert.equal(scanFailure(spawnResult({ status: 1 }), 1000), null);
  assert.equal(
    scanFailure(spawnResult({ status: 2, stderr: "bad rule\n" }), 1000),
    t("checker.err.failed", { status: "2", stderr: "bad rule" }),
  );
  assert.equal(
    scanFailure(spawnResult({ status: null, signal: "SIGKILL" }), 1000),
    t("checker.err.failed", { status: "null", stderr: "" }),
  );
});

test("ast-grep の出力の読めない行は、黙って捨てずに数える", () => {
  const match = JSON.stringify({ ruleId: "r", file: "a.ts", text: "x", range: { start: { line: 0, column: 0 }, end: { line: 0 } } });
  const output = parseScanOutput(`${match}\n{broken\n\n${match}\n`);
  assert.equal(output.matches.length, 2);
  assert.equal(output.unreadable, 1);
});

function parsed(r: RunResult): Record<string, unknown> {
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

function contextOf(out: Record<string, unknown>): string {
  const specific = out.hookSpecificOutput as { additionalContext?: unknown } | undefined;
  return String(specific?.additionalContext);
}

test("書いた後の検査ができなかったら、止めずに知らせる（エージェントには毎回、本人にはセッションで1回だけ）", () => {
  const { root, paths } = setupProject();
  write(root, "src/a.ts", CLEAN_CODE);
  breakCompiledRule(paths);
  const input = {
    session_id: "f1",
    cwd: root,
    tool_name: "Write",
    tool_input: { file_path: path.join(root, "src/a.ts"), content: SQL_VIOLATION },
  };
  write(root, "src/a.ts", SQL_VIOLATION);

  const first = parsed(runHookProc("post-tool-use", input, root));
  assert.equal(first.decision, undefined, "検査できなかっただけでは止めない");
  assert.ok(contextOf(first).includes("src/a.ts を検査できませんでした"), contextOf(first));
  assert.ok(String(first.systemMessage).includes("src/a.ts を検査できませんでした"), String(first.systemMessage));

  const second = parsed(runHookProc("post-tool-use", input, root));
  assert.equal(second.systemMessage, undefined, "本人への知らせはセッションで1回だけ");
  assert.ok(contextOf(second).includes("src/a.ts を検査できませんでした"), contextOf(second));

  const log = fs.readFileSync(path.join(root, ".torus", "cache", "hook-errors.log"), "utf8");
  assert.ok(log.includes("\tpost-tool-use\t"), log);
});

/** Claude Code と同じ順序（書く前のフック → 書き込み → 書いた後のフック）で Write を再現する */
function writeFile(root: string, session: string, rel: string, content: string): void {
  const input = { session_id: session, cwd: root, tool_name: "Write", tool_input: { file_path: path.join(root, rel), content } };
  runHookProc("pre-tool-use", input, root);
  write(root, rel, content);
  runHookProc("post-tool-use", input, root);
}

/** セッションがこのプロジェクトに初めて触れた状態にする（git なら最初のコミットを済ませ、基準の HEAD を記録させる） */
function started(session: string, withGit: boolean): TestProject {
  const project = setupProject();
  // 作業の前からあるファイル（書く前のフックも検査する。新しいファイルなら空の基準の記録ができるので、穴に当たらない）
  write(project.root, "src/a.ts", CLEAN_CODE);
  if (withGit) {
    git(project.root, "init", "-q");
    git(project.root, "add", "-A");
    git(project.root, "commit", "-q", "-m", "first");
  }
  runHookProc("user-prompt-submit", { session_id: session, cwd: project.root, prompt: "作業" }, project.root);
  return project;
}

/** 壊した ast-grep の設定を消し、次の検査で作り直させる（検査の道具が直った状態にする） */
function repairCompiled(paths: ProjectPaths, sgDir: string): void {
  fs.rmSync(sgDir, { recursive: true, force: true });
  fs.rmSync(path.join(paths.cacheDir, "compiled.json"), { force: true });
}

/** 1回目の編集の検査を失敗させ、道具が直ったあとに同じファイルをもう一度編集する */
function failThenEditAgain(project: TestProject, session: string): void {
  const sgDir = path.dirname(loadCompiled(project.paths).sgconfig);
  breakCompiledRule(project.paths);
  writeFile(project.root, session, "src/a.ts", SQL_VIOLATION);
  repairCompiled(project.paths, sgDir);
  writeFile(project.root, session, "src/a.ts", SQL_VIOLATION + CLEAN_CODE);
}

function stopOutput(root: string, session: string): Record<string, unknown> {
  const r = runHookProc("stop", { session_id: session, cwd: root }, root);
  return r.stdout.trim() ? parsed(r) : {};
}

test("検査が失敗した編集で入った違反は、道具が直ったあとの編集で基準に取り込まれず、終了時に止まる", () => {
  const project = started("u1", true);
  failThenEditAgain(project, "u1");
  const out = stopOutput(project.root, "u1");
  assert.equal(out.decision, "block", JSON.stringify(out));
  assert.ok(String(out.reason).includes("src/a.ts:L2 [SEC-INJ-002]"), String(out.reason));
});

test("版の違う記録しかないファイルも、終了時に基準からの変更行で検査する（版が上がる前に入った違反を取り込まない）", () => {
  const { root, paths } = started("u2", true);
  // 版が上がる前のこのセッションで入った違反。前の版の記録（fingerprintVersion なし）だけが残っている
  write(root, "src/a.ts", SQL_VIOLATION + CLEAN_CODE);
  const filesDir = path.join(paths.sessionsDir, "u2", "files");
  fs.mkdirSync(filesDir, { recursive: true });
  const oldState = { file: "src/a.ts", existedAtStart: true, firstBaseline: [], lastBaseline: [], blockedCounts: {}, changedLines: 3, contextShown: true };
  fs.writeFileSync(path.join(filesDir, "0123456789abcdef.json"), JSON.stringify(oldState));
  writeFile(root, "u2", "src/a.ts", SQL_VIOLATION + CLEAN_CODE + "export const later = 1;\n");
  const out = stopOutput(root, "u2");
  assert.equal(out.decision, "block", JSON.stringify(out));
  assert.ok(String(out.reason).includes("src/a.ts:L2 [SEC-INJ-002]"), String(out.reason));
});

test("git の外で検査が失敗した編集があれば、終了時に確かめられなかったと本人に知らせる（セッションで1回）", () => {
  const project = started("u3", false);
  failThenEditAgain(project, "u3");
  const first = stopOutput(project.root, "u3");
  assert.equal(first.decision, undefined, "確かめられないだけでは止めない");
  assert.ok(String(first.systemMessage).includes("終了時の検査を最後までできませんでした"), JSON.stringify(first));
  const second = stopOutput(project.root, "u3");
  assert.equal(second.systemMessage, undefined, "本人への知らせはセッションで1回だけ");
});

test("ast-grep の出力で、JSON として読めても形の違う行は、読めない行に数える", () => {
  const good = { ruleId: "r", file: "a.ts", text: "x", range: { start: { line: 0, column: 0 }, end: { line: 0 } } };
  const lines = [
    good,
    { ...good, ruleId: 1 },
    { ...good, range: { start: { line: "0", column: 0 }, end: { line: 0 } } },
    { ...good, message: 3 },
    { ...good, metadata: { principle: 7 } },
    [good],
  ].map((v) => JSON.stringify(v));
  const output = parseScanOutput(lines.join("\n"));
  assert.equal(output.matches.length, 1);
  assert.equal(output.unreadable, 5);
});

test("check() は ast-grep に時間の上限を渡し、時間切れを errors に入れる（違反がないとは言わない）", () => {
  const { root, paths, compiled } = setupProject();
  write(root, "src/a.ts", SQL_VIOLATION);
  const result = check(paths, compiled, { paths: ["src/a.ts"], timeoutMs: 1 });
  assert.deepEqual(result.errors, [t("checker.err.timeout", { seconds: "1" })]);
  assert.deepEqual(result.findings, []);
});
