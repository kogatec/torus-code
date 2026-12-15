// torus-attack: category=other target=src/core/hookInput.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runHook } from "../../../src/hooks.ts";
import { parseHookInput } from "../../../src/core/hookInput.ts";
import { readFileState, readMeta, writeMeta } from "../../../src/core/session.ts";
import { setupProject, SQL_VIOLATION } from "../../../test/helpers.ts";

/*
 * 仮説：細工したフックの入力（session_id でのパスの移動、型の違う tool_name・file_path・edits・stop_hook_active）で、
 * 状態の置き場所を外へ出したり、入口の確かめを壊したりできるか。防げているなら回帰として残す。
 */

function project(session: string) {
  const p = setupProject();
  writeMeta(p.paths, session, { ...readMeta(p.paths, session), policyShown: true, baseHead: null });
  return p;
}

test("baseline: 形の正しい入力は、そのまま読める", () => {
  const input = parseHookInput({
    session_id: "s1",
    cwd: "/w",
    tool_name: "MultiEdit",
    tool_input: { file_path: "/w/a.ts", edits: [{ old_string: "a", new_string: "b" }] },
    stop_hook_active: true,
  });
  assert.equal(input.session_id, "s1");
  assert.equal(input.cwd, "/w");
  assert.equal(input.tool_name, "MultiEdit");
  assert.equal(input.tool_input?.file_path, "/w/a.ts");
  assert.deepEqual(input.tool_input?.edits, [{ new_string: "b" }]);
  assert.equal(input.stop_hook_active, true);
});

test("attack: session_id のパスの移動や型の違う項目で、状態の置き場所を外へ出したり入口の確かめを壊したりできない", () => {
  const session = "../../../../escaped";
  const { root, paths } = project(session);
  const r = runHook(
    "pre-tool-use",
    { session_id: session, cwd: root, tool_name: "Write", tool_input: { file_path: path.join(root, "src", "c.ts"), content: SQL_VIOLATION } },
    { CLAUDE_PROJECT_DIR: root },
  );
  assert.equal(r.exitCode, 0);
  assert.ok(readFileState(paths, session, "src/c.ts"), "状態はセッションの置き場所の中に作られる");
  assert.equal(fs.existsSync(path.resolve(paths.sessionsDir, session)), false, "セッションの置き場所の外に何も作られない");

  const weird = parseHookInput({
    session_id: 42,
    cwd: ["/"],
    tool_name: ["Write"],
    tool_input: { file_path: { p: 1 }, content: 1, new_string: null, edits: [null, { new_string: 3 }, { new_string: "ok" }, "x"] },
    stop_hook_active: "true",
  });
  assert.equal(weird.session_id, "unknown");
  assert.equal(weird.cwd, undefined);
  assert.equal(weird.tool_name, undefined);
  assert.equal(weird.tool_input?.file_path, undefined);
  assert.equal(weird.tool_input?.content, undefined);
  assert.equal(weird.tool_input?.new_string, undefined);
  assert.deepEqual(weird.tool_input?.edits, [{ new_string: "ok" }]);
  assert.equal(weird.stop_hook_active, false);
  for (const raw of [null, 1, "x", [], { tool_input: [] }, { tool_input: { edits: {} } }, { session_id: "" }]) {
    assert.doesNotThrow(() => parseHookInput(raw));
  }
  assert.equal(parseHookInput({ session_id: "" }).session_id, "unknown");
});
