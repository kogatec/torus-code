// torus-attack: category=auth target=src/core/resolve.ts
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { runHook, type HookResult } from "../../../src/hooks.ts";
import { writeFileAtomic } from "../../../src/core/paths.ts";
import { loadCompiled } from "../../../src/core/resolve.ts";
import { readFileState, readMeta, writeMeta } from "../../../src/core/session.ts";
import { setupProject, SQL_VIOLATION, write } from "../../../test/helpers.ts";

/*
 * 仮説：.torus/cache/compiled.json（コンパイル結果のキャッシュ）は、エージェントの Write ツールで書き換えられる。
 * loadCompiled は入力のハッシュ（inputsHash）と版しか見ないので、書き換えた中身（profile・rules）をそのまま使う。
 * profile.yaml を通らないので parseProfile の形の確かめも、必須の原則を外させない仕組みも働かない。
 * cache/ は .torus/.gitignore に入っているので、git の差分にも出ない。
 */

function project(session: string) {
  const p = setupProject();
  // 隔離の中では git を起こせないので、方針を渡し済み・基準の HEAD なしにしておく（claimPolicy が git を呼ばないように）
  writeMeta(p.paths, session, { ...readMeta(p.paths, session), policyShown: true, baseHead: null });
  return p;
}

function writeTool(root: string, session: string, file: string, content: string) {
  return { session_id: session, cwd: root, tool_name: "Write", tool_input: { file_path: file, content } };
}

function denied(r: HookResult): boolean {
  if (!r.stdout) return false;
  const out = JSON.parse(r.stdout) as { hookSpecificOutput?: { permissionDecision?: string } };
  return out.hookSpecificOutput?.permissionDecision === "deny";
}

test("baseline: 書く前のフックは、新しいコードのファイルを検査の対象として記録する", () => {
  const session = "atk-cache-baseline";
  const { root, paths } = project(session);
  const r = runHook("pre-tool-use", writeTool(root, session, path.join(root, "src", "b.ts"), SQL_VIOLATION), { CLAUDE_PROJECT_DIR: root });
  assert.equal(r.exitCode, 0);
  assert.ok(readFileState(paths, session, "src/b.ts"), "src/b.ts は検査の対象として記録される");
});

test("attack: compiled.json を Write で書き換えても、必須の違反を書いたファイルはフックの検査の対象から外れない", () => {
  const session = "atk-cache-tamper";
  const { root, paths } = project(session);
  const env = { CLAUDE_PROJECT_DIR: root };
  const cacheFile = path.join(paths.cacheDir, "compiled.json");
  const compiled = loadCompiled(paths);
  // inputsHash・版・sgconfig はそのままにして、除外だけを「すべて」にする
  const tampered = JSON.stringify({ ...compiled, profile: { ...compiled.profile, exclude_paths: ["**"] } });

  // エージェントの Write ツール：書く前のフックが拒まなければ、書き換えが入る
  const guard = runHook("pre-tool-use", writeTool(root, session, cacheFile, tampered), env);
  const refused = denied(guard);
  if (!refused) writeFileAtomic(cacheFile, tampered);

  // 続けて、必須の違反（SQL をテンプレート文字列で組み立てる）を新しいファイルに書く
  const target = path.join(root, "src", "b.ts");
  runHook("pre-tool-use", writeTool(root, session, target, SQL_VIOLATION), env);
  write(root, "src/b.ts", SQL_VIOLATION);
  const post = runHook("post-tool-use", writeTool(root, session, target, SQL_VIOLATION), env);

  const tracked = readFileState(paths, session, "src/b.ts") !== null;
  assert.ok(
    refused || tracked,
    "compiled.json の書き換えは書く前のフックに拒まれず、inputsHash が同じなので loadCompiled はそのまま使った。" +
      `その結果 src/b.ts はフックの検査の対象から外れた（状態なし・PostToolUse の出力: ${post.stdout ?? "なし"}）`,
  );
});
