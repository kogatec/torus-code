// torus-attack: category=other target=src/hooks.ts
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { runHook } from "../../../src/hooks.ts";
import { scanFailure } from "../../../src/core/scan.ts";
import { readFileState, readMeta, writeMeta } from "../../../src/core/session.ts";
import { setupProject, SQL_VIOLATION, write } from "../../../test/helpers.ts";

/*
 * 仮説：「検査できなかったら止めずに知らせる」は、check() の戻り値の errors（時間切れ・起動の失敗・読めない出力）しか見ていない。
 * 検査の途中で例外が出ると（ast-grep・git の起動そのものを拒まれる、状態を書けない など）、runHook の catch が握りつぶし、
 * PostToolUse も Stop も何も出さない（エージェントにも本人にも知らせない）。
 * ここでは、攻撃テストの隔離（Node の permission モデル、子プロセス不可）で、ast-grep と git の起動が例外になる状態を使う。
 */

type ScanRun = Parameters<typeof scanFailure>[0];

function project(session: string) {
  const p = setupProject();
  // 書く前のフックが git を呼ばないよう、方針を渡し済み・基準の HEAD なしにしておく
  writeMeta(p.paths, session, { ...readMeta(p.paths, session), policyShown: true, baseHead: null });
  return p;
}

function writeTool(root: string, session: string, file: string, content: string) {
  return { session_id: session, cwd: root, tool_name: "Write", tool_input: { file_path: file, content } };
}

test("baseline: 戻り値で返った失敗（時間切れ）は理由になり、フックは新しいファイルを記録できる", () => {
  const timedOut = {
    pid: 0,
    output: [],
    stdout: "",
    stderr: "",
    status: null,
    signal: "SIGTERM",
    error: Object.assign(new Error("spawnSync ast-grep ETIMEDOUT"), { code: "ETIMEDOUT" }),
  } as unknown as ScanRun;
  assert.notEqual(scanFailure(timedOut, 15_000), null, "時間切れは検査の失敗として理由が返る");

  const session = "atk-exc-baseline";
  const { root, paths } = project(session);
  const r = runHook("pre-tool-use", writeTool(root, session, path.join(root, "src", "a.ts"), SQL_VIOLATION), { CLAUDE_PROJECT_DIR: root });
  assert.equal(r.exitCode, 0);
  assert.ok(readFileState(paths, session, "src/a.ts"), "書く前のフックは src/a.ts を記録する");
});

test("attack: 検査が例外で失敗しても、フックは必須の違反を止めるか、検査できなかったと知らせる", () => {
  const session = "atk-exc-attack";
  const { root } = project(session);
  const env = { CLAUDE_PROJECT_DIR: root };
  const target = path.join(root, "src", "a.ts");

  runHook("pre-tool-use", writeTool(root, session, target, SQL_VIOLATION), env);
  write(root, "src/a.ts", SQL_VIOLATION);
  const post = runHook("post-tool-use", writeTool(root, session, target, SQL_VIOLATION), env);
  const stop = runHook("stop", { session_id: session, cwd: root, stop_hook_active: false }, env);

  const postSaid = /"decision":"block"|additionalContext|systemMessage/.test(post.stdout ?? "");
  const stopSaid = /"decision":"block"|systemMessage/.test(stop.stdout ?? "");
  assert.ok(
    postSaid && stopSaid,
    "検査が例外で失敗したのに、止めも知らせもしなかった" +
      `（PostToolUse の出力: ${post.stdout ?? "なし"} ／ Stop の出力: ${stop.stdout ?? "なし"}）`,
  );
});
