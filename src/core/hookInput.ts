import { asPlain, isPlain, stringOrUndefined } from "./shape.ts";

/**
 * Claude Code がフックに渡す入力（標準入力の JSON）を、入口で確かめた形にする。
 * 名前は Claude Code のまま（locate.ts・attack/guard.ts の入力の形とそろえる）。形の違う項目は捨てる
 */

/** ファイルを書くツールの入力のうち、ここで使う項目 */
export interface ToolInput {
  file_path?: string;
  notebook_path?: string;
  /** Write の中身 */
  content?: string;
  /** Edit の置き換え後の文字列 */
  new_string?: string;
  /** MultiEdit の各編集（new_string が文字列のものだけ） */
  edits: { new_string: string }[];
}

/** フックの入力のうち、Torus Code が使う項目 */
export interface HookInput {
  /** 空・文字列でないときは "unknown" */
  session_id: string;
  cwd?: string;
  tool_name?: string;
  tool_input: ToolInput | null;
  prompt?: string;
  stop_hook_active: boolean;
}

const UNKNOWN_SESSION = "unknown";

function parseEdits(v: unknown): { new_string: string }[] {
  if (!Array.isArray(v)) return [];
  const edits: { new_string: string }[] = [];
  for (const e of v) {
    if (isPlain(e) && typeof e.new_string === "string") edits.push({ new_string: e.new_string });
  }
  return edits;
}

function parseToolInput(v: unknown): ToolInput | null {
  if (!isPlain(v)) return null;
  return {
    file_path: stringOrUndefined(v.file_path),
    notebook_path: stringOrUndefined(v.notebook_path),
    content: stringOrUndefined(v.content),
    new_string: stringOrUndefined(v.new_string),
    edits: parseEdits(v.edits),
  };
}

/** フックの入力を確かめる（JSON として読めなかった入力・オブジェクトでない入力は、空の入力として扱う） */
export function parseHookInput(raw: unknown): HookInput {
  const input = asPlain(raw);
  const session = stringOrUndefined(input.session_id);
  return {
    session_id: session ? session : UNKNOWN_SESSION,
    cwd: stringOrUndefined(input.cwd),
    tool_name: stringOrUndefined(input.tool_name),
    tool_input: parseToolInput(input.tool_input),
    prompt: stringOrUndefined(input.prompt),
    stop_hook_active: typeof input.stop_hook_active === "boolean" && input.stop_hook_active,
  };
}
