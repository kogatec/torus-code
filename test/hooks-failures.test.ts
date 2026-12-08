import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { check } from "../src/core/checker.ts";
import {
  addSecondaryRule,
  breakCompiledRule,
  CLEAN_CODE,
  git,
  hookHome,
  isBlock,
  replaceWithDir,
  replaceWithFile,
  runHookProc,
  setupProject,
  SQL_VIOLATION,
  write,
  writeWithHooks as writeFile,
} from "./helpers.ts";

/**
 * フックの検査の一部が失敗したとき・compile でルールを外したときの扱い。どちらでも、すでにある違反を新しいものと
 * 取り違えて止めず、新しい違反を見逃さないこと
 */

/** キャッシュ（ast-grep の設定と compiled.json）を消し、次の検査で作り直させる（壊した設定が直った状態にする） */
function rebuildCache(cacheDir: string): void {
  for (const name of fs.readdirSync(cacheDir).filter((n) => n.startsWith("sg-") || n.startsWith("compiled.json"))) {
    fs.rmSync(path.join(cacheDir, name), { recursive: true, force: true });
  }
}

/** Edit の入力（old_string は使わない。書き込みはテストが自分でする） */
function editInput(session: string, root: string, rel: string, oldString: string, newString: string): Record<string, unknown> {
  return { session_id: session, cwd: root, tool_name: "Edit", tool_input: { file_path: path.join(root, rel), old_string: oldString, new_string: newString } };
}

test("編集後の検査：1つのパックの検査が失敗しても、ほかのパックの必須の違反では止め、失敗は hook-errors.log に残す", () => {
  const { root, paths } = setupProject();
  // フックの子プロセスの鍵でキャッシュを作ってから、副スタイルの設定だけを壊す
  runHookProc("user-prompt-submit", { session_id: "p1", cwd: root, prompt: "こんにちは" }, root);
  breakCompiledRule(paths, { onlyPack: "maintainable", home: hookHome(root) });
  const { post } = writeFile(root, "p1", "src/repo.ts", SQL_VIOLATION);
  assert.ok(isBlock(post), post.stdout);
  const log = fs.readFileSync(path.join(root, ".torus", "cache", "hook-errors.log"), "utf8");
  assert.ok(log.includes("\tpost-tool-use\t") && log.includes("パック maintainable"), log);
});

test("編集前の検査が一部のパックだけ失敗したときは基準を作らず、すでにある違反を新しいものとして止めない。失敗は hook-errors.log に残す", () => {
  const { root, paths } = setupProject();
  write(root, "src/old.ts", SQL_VIOLATION);
  // フックの子プロセスの鍵でキャッシュを作ってから、中核のパックの設定だけを壊す（編集前の検査では中核だけが失敗する）
  runHookProc("user-prompt-submit", { session_id: "p2", cwd: root, prompt: "こんにちは" }, root);
  breakCompiledRule(paths, { onlyPack: "security-resilience", home: hookHome(root) });
  const added = CLEAN_CODE.replace("add", "sum");
  const edit = editInput("p2", root, "src/old.ts", "x", added);
  runHookProc("pre-tool-use", { ...edit, hook_event_name: "PreToolUse" }, root);
  // 編集の間にキャッシュが作り直され、編集後の検査では中核のパックも動く
  rebuildCache(paths.cacheDir);
  write(root, "src/old.ts", SQL_VIOLATION + "\n" + added);
  const post = runHookProc("post-tool-use", { ...edit, hook_event_name: "PostToolUse" }, root);
  assert.ok(!isBlock(post), post.stdout);
  const log = fs.readFileSync(path.join(paths.cacheDir, "hook-errors.log"), "utf8");
  assert.ok(log.includes("\tpre-tool-use\t") && log.includes("パック security-resilience"), log);
});

test("compile で外したルールがあっても、編集前の基準は作る：すでにある違反を残した Write では止めず、1行の一部を変えて入れた違反は止める", () => {
  const { root, paths } = setupProject();
  // 副スタイルの TypeScript のルールを1本、ast-grep が読めない形で足す（compile はそのルールだけを外す）
  addSecondaryRule(root, { id: "zz-broken", language: "TypeScript", rule: { regex: "(" } }, { refer: true });
  write(root, "src/old.ts", SQL_VIOLATION);
  write(root, "src/repo.ts", SQL_VIOLATION.replace("${id}", "1"));
  runHookProc("user-prompt-submit", { session_id: "b1", cwd: root, prompt: "こんにちは" }, root);
  const kept = writeFile(root, "b1", "src/old.ts", SQL_VIOLATION + "\n" + CLEAN_CODE.replace("add", "sum"));
  assert.ok(!isBlock(kept.post), `すでにある違反で止めた：${kept.post.stdout}`);
  const edit = editInput("b1", root, "src/repo.ts", "= 1", "= ${id}");
  runHookProc("pre-tool-use", { ...edit, hook_event_name: "PreToolUse" }, root);
  write(root, "src/repo.ts", SQL_VIOLATION);
  const post = runHookProc("post-tool-use", { ...edit, hook_event_name: "PostToolUse" }, root);
  assert.ok(isBlock(post), `1行の一部を変えて入れた違反を見逃した：${post.stdout}`);
  const stop = runHookProc("stop", { session_id: "b1", cwd: root }, root);
  assert.ok(isBlock(stop) && !stop.stdout.includes("src/old.ts"), `終了時に、すでにある違反で止めた：${stop.stdout}`);
  // 外したルールは毎回同じなので、失敗として hook-errors.log には残さない（warnings で知らせている）
  assert.ok(!fs.existsSync(path.join(paths.cacheDir, "hook-errors.log")), "外したルールを失敗として記録した");
});

test("編集後の検査で一部のパックを検査できずに状態を作ったときは、終了時に、そのパックのすでにある違反で止めない", () => {
  const { root, paths } = setupProject();
  write(root, "src/old.ts", SQL_VIOLATION);
  runHookProc("user-prompt-submit", { session_id: "b2", cwd: root, prompt: "こんにちは" }, root);
  // 編集前のフックが動かず、編集後の検査では中核のパックだけが失敗する
  breakCompiledRule(paths, { onlyPack: "security-resilience", home: hookHome(root) });
  const added = CLEAN_CODE.replace("add", "sum");
  write(root, "src/old.ts", SQL_VIOLATION + "\n" + added);
  runHookProc("post-tool-use", { ...editInput("b2", root, "src/old.ts", "x", added), hook_event_name: "PostToolUse" }, root);
  // 終了時には中核のパックも動く
  rebuildCache(paths.cacheDir);
  const stop = runHookProc("stop", { session_id: "b2", cwd: root }, root);
  assert.equal(stop.stdout, "", "基準に入っていない中核のパックの、すでにある違反で止めた");
});

test("セッションの記録の場所や ledger.jsonl が別の種類のものに替わっていても、編集後の検査は必須の違反で止める", () => {
  const swaps = [
    { name: ".torus/cache/sessions がファイル", swap: (root: string) => replaceWithFile(path.join(root, ".torus", "cache", "sessions")) },
    { name: ".torus/ledger.jsonl がフォルダ", swap: (root: string) => replaceWithDir(path.join(root, ".torus", "ledger.jsonl")) },
  ];
  for (const { name, swap } of swaps) {
    const { root } = setupProject();
    runHookProc("user-prompt-submit", { session_id: "c1", cwd: root, prompt: "こんにちは" }, root);
    swap(root);
    const { post } = writeFile(root, "c1", "src/repo.ts", SQL_VIOLATION);
    assert.ok(isBlock(post), `${name}：${post.stdout}`);
  }
});

test("形の違うセッションの記録があっても、終了時の検査は残った必須の違反で止める", () => {
  const { root, paths } = setupProject();
  runHookProc("user-prompt-submit", { session_id: "c2", cwd: root, prompt: "こんにちは" }, root);
  writeFile(root, "c2", "src/repo.ts", SQL_VIOLATION);
  // 同じセッションの状態のフォルダに、形の違う記録を置く
  fs.writeFileSync(path.join(paths.sessionsDir, "c2", "files", "0000000000000000.json"), "{}");
  const stop = runHookProc("stop", { session_id: "c2", cwd: root }, root);
  assert.ok(isBlock(stop), stop.stdout);
});

test("リポジトリの .gitignore・.ignore に ast-grep が読めない行があっても、検査は動き、フックは必須の違反を止める", () => {
  const { root, paths, compiled } = setupProject();
  git(root, "init", "-q");
  // git では正しい行だが、ast-grep の glob としては読めない。ast-grep はルールのフォルダを歩くときに、親フォルダのこれらも読む
  write(root, ".gitignore", "a}\n");
  write(root, ".ignore", "{\n");
  write(root, "src/repo.ts", SQL_VIOLATION);
  for (const opts of [{}, { paths: ["src/repo.ts"] }]) {
    const result = check(paths, compiled, opts);
    assert.deepEqual(result.errors, [], JSON.stringify(opts));
    assert.ok(result.findings.some((f) => f.principle === "SEC-INJ-002" && f.blocking), JSON.stringify(opts));
  }
  // フックは、どのパックも検査できないと止めずに通すので、この1行で必須の検査を外せていた
  const { post } = writeFile(root, "s-ignore", "src/new.ts", SQL_VIOLATION);
  assert.ok(isBlock(post), post.stdout);
});
