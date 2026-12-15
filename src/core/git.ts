import { spawnSync } from "node:child_process";

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** git の呼び出しを待つ上限。超えたら止め、失敗（status が 0 でない）として呼び出し側に返す */
const GIT_TIMEOUT_MS = 20 * 1000;

/** root で git を実行する。失敗しても例外にせず、呼び出し側が status で判断する */
export function git(root: string, args: string[]) {
  return spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: MAX_OUTPUT_BYTES, timeout: GIT_TIMEOUT_MS });
}

/** 今の HEAD のコミット。最初のコミット前や git の外なら null */
export function currentHead(root: string): string | null {
  const head = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return head.status === 0 ? head.stdout.trim() : null;
}

/** git が出すファイル名の一覧（args の先頭はサブコマンド）。-z で受け取り、日本語などの名前を引用符付きにしない。失敗したら null */
export function gitNames(root: string, args: string[]): string[] | null {
  const [command, ...rest] = args;
  const listing = git(root, [command, "-z", ...rest]);
  return listing.status === 0 ? listing.stdout.split("\0").filter(Boolean) : null;
}

/** git と同じだが、出力を文字列にせずバイト列のまま返す（ファイルの中身をそのまま書き出すとき） */
export function gitBytes(root: string, args: string[]) {
  return spawnSync("git", ["-C", root, ...args], { maxBuffer: MAX_OUTPUT_BYTES, timeout: GIT_TIMEOUT_MS });
}
