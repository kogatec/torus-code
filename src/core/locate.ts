import path from "node:path";
import { findProjectRoot, relativeToRoot } from "./paths.ts";

/**
 * フックの入力から、どのプロジェクトの話かを決める。
 * CLAUDE_PROJECT_DIR はセッションを始めた場所のまま変わらないので、それだけに頼ると、
 * 途中でフォルダを移ったセッションでプロジェクトを見失う
 */

/** 検査の対象になる、ファイルを書くツール */
export const EDIT_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit"]);

/** フックの入力のうち、場所を決めるのに使う項目 */
export interface HookLocation {
  cwd?: unknown;
  tool_name?: unknown;
  tool_input?: { file_path?: unknown } | null;
}

function nonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** dir が base の外にあるか（どちらかがなければ false） */
function isOutside(base: string | null, dir: string | null): boolean {
  if (base === null || dir === null) return false;
  return relativeToRoot(base, dir) === null;
}

/**
 * プロジェクトを探す起点の候補（先に見るものから順に）。始めた場所の外へ移ったとき（アプリでフォルダを移した、
 * cd で別の場所へ行った）は今いる場所（cwd）を先に見る。始めた場所の中にいるあいだは、今までどおり始めた場所を先に見る
 */
export function startDirs(input: HookLocation, env: NodeJS.ProcessEnv): string[] {
  const cwdText = nonEmptyString(input.cwd);
  const cwd = cwdText === null ? null : path.resolve(cwdText);
  const started = env.CLAUDE_PROJECT_DIR ? path.resolve(env.CLAUDE_PROJECT_DIR) : null;
  const ordered = isOutside(started, cwd) ? [cwd, started] : [started, cwd];
  return [...new Set([...ordered, process.cwd()].filter((d): d is string => d !== null))];
}

/** 候補を順に見て、最初に見つかったプロジェクトのルート。なければ null */
export function firstProjectRoot(dirs: string[]): string | null {
  for (const dir of dirs) {
    const root = findProjectRoot(dir);
    if (root) return root;
  }
  return null;
}

/** 編集するファイルが属するプロジェクトのルート。セッションを始めた場所ではなく、ファイルの場所から探す */
export function projectOfEdit(input: HookLocation, dirs: string[]): string | null {
  if (typeof input.tool_name !== "string" || !EDIT_TOOLS.has(input.tool_name)) return null;
  const filePath = nonEmptyString(input.tool_input?.file_path);
  if (filePath === null) return null;
  const base = nonEmptyString(input.cwd) ?? dirs[0] ?? process.cwd();
  return findProjectRoot(path.dirname(path.resolve(base, filePath)));
}
