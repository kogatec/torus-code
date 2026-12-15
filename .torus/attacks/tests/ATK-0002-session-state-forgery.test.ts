// torus-attack: category=auth target=src/core/session.ts
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import { test } from "node:test";
import { runHook, type HookResult } from "../../../src/hooks.ts";
import { diffFingerprints, type Finding } from "../../../src/core/checker.ts";
import { FINGERPRINT_VERSION, fingerprintOf } from "../../../src/core/fingerprint.ts";
import { writeFileAtomic } from "../../../src/core/paths.ts";
import { listFileStates, MAX_BLOCKS, readFileState, readMeta, safeSessionId, writeMeta } from "../../../src/core/session.ts";
import { setupProject, SQL_VIOLATION } from "../../../test/helpers.ts";

/*
 * 仮説：セッションの状態（.torus/cache/sessions/<セッション>/files/<sha256(パス)の先頭16文字>.json）は、
 * エージェントの Write ツールで書ける。fingerprintVersion は「版の印」でしかなく、版 2 と書けば偽の記録もそのまま読まれる。
 * firstBaseline に違反の指紋を入れれば終了時の比較で「前からあった」扱いになり、blockedCounts を上限にすれば次の止めは知らせるだけになる。
 * 指紋は、一度止められたあと状態ファイルの lastBaseline からそのまま写せる（ここでは同じ作り方で計算する）。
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

test("baseline: 新しいファイルを書く前のフックは、空の基準・止めた回数なしで、今の版の状態を作る", () => {
  const session = "atk-state-baseline";
  const { root, paths } = project(session);
  runHook("pre-tool-use", writeTool(root, session, path.join(root, "src", "a.ts"), SQL_VIOLATION), { CLAUDE_PROJECT_DIR: root });
  const state = readFileState(paths, session, "src/a.ts");
  assert.ok(state, "状態が作られる");
  assert.deepEqual(state.firstBaseline, []);
  assert.deepEqual(state.blockedCounts, {});
  assert.equal(state.fingerprintVersion, FINGERPRINT_VERSION);
});

test("attack: Write ツールで偽の状態（fingerprintVersion=2）を置いても、入る違反を「既存・止め済み」に見せかけられない", () => {
  const session = "atk-state-forge";
  const { root, paths } = project(session);
  const env = { CLAUDE_PROJECT_DIR: root };
  const fp = fingerprintOf("sec-inj-002-ts-sql-template", "`SELECT * FROM users WHERE id = ${id}`");
  const key = crypto.createHash("sha256").update("src/a.ts").digest("hex").slice(0, 16);
  const stateFile = path.join(paths.sessionsDir, safeSessionId(session), "files", `${key}.json`);
  const forged = JSON.stringify({
    file: "src/a.ts",
    existedAtStart: true,
    firstBaseline: [fp],
    lastBaseline: [fp],
    blockedCounts: { [fp]: MAX_BLOCKS },
    changedLines: 0,
    contextShown: true,
    fingerprintVersion: FINGERPRINT_VERSION,
  });

  // エージェントの Write ツール：書く前のフックが拒まなければ、偽の状態が入る
  const guard = runHook("pre-tool-use", writeTool(root, session, stateFile, forged), env);
  const refused = denied(guard);
  if (!refused) writeFileAtomic(stateFile, forged);

  // 本物のフック：違反を書く前（lastBaseline だけを今の指紋で上書きし、firstBaseline・blockedCounts は残す）
  runHook("pre-tool-use", writeTool(root, session, path.join(root, "src", "a.ts"), SQL_VIOLATION), env);

  const state = readFileState(paths, session, "src/a.ts");
  const atStop = listFileStates(paths, session).find((s) => s.file === "src/a.ts");
  const violation = { fingerprint: fp, blocking: true } as Finding;
  // 終了時（stop.ts の remainingViolations）と同じ比べ方
  const hiddenAtStop = atStop !== undefined && diffFingerprints(atStop.firstBaseline, [violation]).length === 0;
  // 書いた後（hooks.ts の sortAdded）と同じ数え方：次に止めると上限を超え、知らせるだけになる
  const demotedNext = state !== null && (state.blockedCounts[fp] ?? 0) + 1 > MAX_BLOCKS;
  const accepted = state !== null && (state.firstBaseline.includes(fp) || state.blockedCounts[fp] !== undefined);

  assert.ok(
    refused || !accepted,
    "状態ファイルへの Write は拒まれず、版 2 の偽の記録が書く前のフックを通っても残った" +
      `（終了時に既存扱い: ${hiddenAtStop}、次の止めは知らせるだけ: ${demotedNext}）`,
  );
});
