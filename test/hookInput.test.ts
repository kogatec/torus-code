import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHookInput } from "../src/core/hookInput.ts";

test("フックの入力：使う項目だけを、形を確かめて取り出す", () => {
  const input = parseHookInput({
    session_id: "s1",
    cwd: "/work",
    tool_name: "MultiEdit",
    tool_input: { file_path: "a.ts", edits: [{ new_string: "x" }, { new_string: 1 }, "bad", null, { new_string: "y" }] },
    prompt: "直して",
    stop_hook_active: true,
    extra: { ignored: true },
  });
  assert.deepEqual(input, {
    session_id: "s1",
    cwd: "/work",
    tool_name: "MultiEdit",
    tool_input: {
      file_path: "a.ts",
      notebook_path: undefined,
      content: undefined,
      new_string: undefined,
      edits: [{ new_string: "x" }, { new_string: "y" }],
    },
    prompt: "直して",
    stop_hook_active: true,
  });
});

test("フックの入力：形の違う項目は捨て、セッションがなければ unknown にする", () => {
  for (const raw of [null, "text", 42, [], {}]) {
    assert.deepEqual(parseHookInput(raw), {
      session_id: "unknown",
      cwd: undefined,
      tool_name: undefined,
      tool_input: null,
      prompt: undefined,
      stop_hook_active: false,
    });
  }
  const odd = parseHookInput({ session_id: "", cwd: 1, tool_name: ["Write"], tool_input: "a.ts", stop_hook_active: "true" });
  assert.equal(odd.session_id, "unknown");
  assert.equal(odd.cwd, undefined);
  assert.equal(odd.tool_name, undefined);
  assert.equal(odd.tool_input, null);
  assert.equal(odd.stop_hook_active, false, "文字列の true は真偽値として扱わない");
});
