import path from "node:path";
import { t } from "../i18n.ts";
import { findProjectRoot, relativeToRoot } from "../paths.ts";
import { ATTACK_REGISTRY_FILE, ATTACK_TEST_DIR } from "./limits.ts";

/** ファイルを書き換えるツール（NotebookEdit は notebook_path） */
const WRITE_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

interface GuardInput {
  cwd?: unknown;
  tool_name?: unknown;
  tool_input?: { file_path?: unknown; notebook_path?: unknown } | null;
}

/** 登録簿と、登録済みの攻撃テスト（ATK- で始まる名前）は、torus attack のコマンドだけで変える。下書き（ATK- で始まらない名前）は通す */
export function isProtectedAttackPath(rel: string): boolean {
  const lower = rel.toLowerCase();
  if (lower === ATTACK_REGISTRY_FILE) return true;
  const dir = `${ATTACK_TEST_DIR}/`;
  return lower.startsWith(dir) && path.posix.basename(lower).startsWith("atk-");
}

/**
 * Torus Code が作る記録（コンパイル結果のキャッシュ・セッションの状態・ログ）。手で書き換えるものではなく、
 * 書き換えると検査の対象や基準を偽れる（除外を足す、違反を「前からあった」ことにする）
 */
export function isProtectedCachePath(rel: string): boolean {
  return rel.toLowerCase().startsWith(".torus/cache/");
}

/** 守る場所なら、拒む理由の文（守らない場所なら null） */
function guardReason(rel: string): string | null {
  if (isProtectedAttackPath(rel)) return t("hook.attackGuard", { file: rel });
  if (isProtectedCachePath(rel)) return t("hook.cacheGuard", { file: rel });
  return null;
}

/**
 * PreToolUse：登録簿・登録済みの攻撃テストと、Torus Code の記録（.torus/cache）への Write / Edit / MultiEdit / NotebookEdit を拒む（理由つき）。
 * 攻撃テストや記録を書き換えて「防御された」「検査の外」「前からあった」ことにするのを止めるため。
 * ここで守れるのはツール経由の書き換えだけ（Bash は別。README の限界）。対象でなければ null
 */
export function guardProtectedFiles(input: GuardInput, fallbackDir: string): string | null {
  if (typeof input.tool_name !== "string" || !WRITE_TOOLS.has(input.tool_name)) return null;
  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (typeof target !== "string" || target === "") return null;
  const base = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : fallbackDir;
  const abs = path.resolve(base, target);
  const root = findProjectRoot(path.dirname(abs));
  const rel = root === null ? null : relativeToRoot(root, abs);
  const reason = rel === null ? null : guardReason(rel);
  if (reason === null) return null;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
}
