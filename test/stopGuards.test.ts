import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { t } from "../src/core/i18n.ts";
import { loadCompiled } from "../src/core/resolve.ts";
import { STOP_BUDGET_MS, stopReason } from "../src/core/stop.ts";
import { runHookProc, setupProject, SQL_VIOLATION, write } from "./helpers.ts";

/** Claude Code と同じ順序（書く前のフック → 書き込み → 書いた後のフック）で Write を再現する */
function writeFile(root: string, session: string, rel: string, content: string): void {
  const input = { session_id: session, cwd: root, tool_name: "Write", tool_input: { file_path: path.join(root, rel), content } };
  runHookProc("pre-tool-use", input, root);
  write(root, rel, content);
  runHookProc("post-tool-use", input, root);
}

test("終了時の検査は、締め切りを過ぎたら検査せず、確かめられなかったと記録する（黙って通さない）", () => {
  const { root } = setupProject();
  writeFile(root, "d1", "src/a.ts", SQL_VIOLATION);
  const errors: string[] = [];
  const logError = (_root: string, err: unknown) => errors.push(err instanceof Error ? err.message : String(err));
  // 1回目（締め切りを決める時刻）のあとは、いつも締め切りを過ぎている時計
  let calls = 0;
  const late = () => (calls++ === 0 ? 0 : STOP_BUDGET_MS + 1);
  const skipped = stopReason([root], "d1", logError, { now: late });
  assert.ok(!String(skipped ?? "").includes("SEC-INJ-002"), String(skipped));
  assert.ok(errors.includes(t("hook.stopOutOfTime")), JSON.stringify(errors));
  // 締め切りの内なら、同じ違反で止める
  const checked = stopReason([root], "d1", logError);
  assert.ok(String(checked).includes("src/a.ts:L2 [SEC-INJ-002]"), String(checked));
});

test("Torus Code の記録（.torus/cache）への Write は拒む。設定ファイルへの Write は通す", () => {
  const { root } = setupProject();
  const writeTo = (rel: string) =>
    runHookProc("pre-tool-use", { session_id: "g1", cwd: root, tool_name: "Write", tool_input: { file_path: path.join(root, rel), content: "{}" } }, root);
  for (const rel of [".torus/cache/compiled.json", ".torus/cache/sessions/g1/files/0123456789abcdef.json", ".TORUS/Cache/compiled.json"]) {
    const out = JSON.parse(writeTo(rel).stdout) as { hookSpecificOutput?: { permissionDecision?: string } };
    assert.equal(out.hookSpecificOutput?.permissionDecision, "deny", rel);
  }
  assert.doesNotMatch(writeTo(".torus/profile.yaml").stdout, /"deny"/);
});

test("ルールの重さ off は、使わないルールとして外す（warning に読み替えて有効にしない）", () => {
  const { paths } = setupProject();
  const ruleFile = path.join(paths.packsDir, "security-resilience", "rules", "SEC-INJ-002.yml");
  // ファイルの最初のルール（sec-inj-002-ts-sql-concat）だけを off にする
  fs.writeFileSync(ruleFile, fs.readFileSync(ruleFile, "utf8").replace("severity: error", "severity: off"));
  const ids = loadCompiled(paths).rules.map((r) => r.id);
  assert.ok(!ids.includes("sec-inj-002-ts-sql-concat"), "off のルールが有効になった");
  assert.ok(ids.includes("sec-inj-002-ts-sql-template"), "同じファイルのほかのルールは残る");
});
