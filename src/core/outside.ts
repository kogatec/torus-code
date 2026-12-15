import fs from "node:fs";
import path from "node:path";
import { currentHead, git, gitNames } from "./git.ts";
import { languageOf, type ProjectPaths } from "./paths.ts";

/** Edit・Write を通さずに変わったファイルと、比べた基準 */
export interface OutsideEdits {
  files: string[];
  /** 比べた基準のコミット。null はコミットがなく、すべての行を新しいものとみなす */
  base: string | null;
  /** git のリポジトリか（git の外では比べる基準がない） */
  inGit: boolean;
}

/**
 * 比べる基準：セッションがこのプロジェクトに初めて触れたときの HEAD（作業中にコミットしたファイルも見るため）。
 * その記録がない・コミットが見つからないときは今の HEAD。初めて触れたときにコミットがなかったなら null
 */
function baseCommit(root: string, startHead: string | null | undefined): string | null {
  if (startHead === null) return null;
  if (startHead !== undefined && git(root, ["cat-file", "-e", `${startHead}^{commit}`]).status === 0) return startHead;
  return currentHead(root);
}

/**
 * Edit・Write を通さずに（Bash・エディタなど）変わったファイル。基準から変わっている対応言語のファイル
 * （追跡していないものも含む）のうち、since（ミリ秒の時刻）より後に更新され、編集の記録（recorded）にないもの。
 * git の外では、比べる基準がないので空
 */
export function changedOutsideEdits(
  paths: ProjectPaths,
  since: number,
  recorded: ReadonlySet<string>,
  startHead: string | null | undefined,
): OutsideEdits {
  const root = paths.root;
  if (git(root, ["rev-parse", "--is-inside-work-tree"]).status !== 0) return { files: [], base: null, inGit: false };
  const base = baseCommit(root, startHead);
  // 基準の後ろに -- を置き、同じ名前のファイルやディレクトリがあっても基準として読ませる
  const tracked = gitNames(root, base ? ["diff", "--name-only", "--relative", base, "--"] : ["ls-files"]) ?? [];
  const untracked = gitNames(root, ["ls-files", "--others", "--exclude-standard"]) ?? [];
  const candidates = [...new Set([...tracked, ...untracked])].filter((rel) => languageOf(rel) !== null && !recorded.has(rel));
  return { files: candidates.filter((rel) => modifiedSince(path.join(root, rel), since)), base, inGit: true };
}

/** file が since より後に更新されたか（消えていれば false） */
function modifiedSince(file: string, since: number): boolean {
  try {
    return fs.statSync(file).mtimeMs >= since;
  } catch {
    return false;
  }
}
