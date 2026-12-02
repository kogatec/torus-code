import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { firstProjectRoot, projectOfEdit, startDirs } from "../src/core/locate.ts";
import { setupProject, tmpDir } from "./helpers.ts";

test("startDirs：始めた場所の中にいるあいだは始めた場所を先に、外へ移ったら今いる場所を先に見る", () => {
  const started = tmpDir();
  const inside = path.join(started, "src");
  const outside = tmpDir();
  const env = { CLAUDE_PROJECT_DIR: started };
  assert.deepEqual(startDirs({ cwd: inside }, env).slice(0, 2), [started, inside]);
  assert.deepEqual(startDirs({ cwd: started }, env)[0], started);
  assert.deepEqual(startDirs({ cwd: outside }, env).slice(0, 2), [outside, started]);
  // どちらかがなくても動き、最後に process.cwd() を見る
  assert.deepEqual(startDirs({}, env), [...new Set([started, process.cwd()])]);
  assert.deepEqual(startDirs({ cwd: outside }, {}), [...new Set([outside, process.cwd()])]);
});

test("firstProjectRoot：候補を順に見て、最初に見つかったプロジェクトを返す", () => {
  const { root } = setupProject();
  const empty = tmpDir();
  assert.equal(firstProjectRoot([empty, path.join(root, "src", "deep")]), root);
  assert.equal(firstProjectRoot([empty]), null);
});

test("projectOfEdit：ファイルの場所でプロジェクトを決める（相対パスは cwd から）。書くツールでなければ null", () => {
  const { root } = setupProject();
  const elsewhere = tmpDir();
  const write = (filePath: string, cwd?: string) =>
    projectOfEdit({ cwd, tool_name: "Write", tool_input: { file_path: filePath } }, [elsewhere]);
  assert.equal(write(path.join(root, "src", "new", "a.ts")), root, "まだないディレクトリでも");
  assert.equal(write("src/a.ts", root), root);
  assert.equal(write(path.join(elsewhere, "a.ts")), null);
  assert.equal(projectOfEdit({ tool_name: "Bash", tool_input: { file_path: path.join(root, "a.ts") } }, [root]), null);
  assert.equal(projectOfEdit({ tool_name: "Edit", tool_input: {} }, [root]), null);
});
