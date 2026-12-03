import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, emptyResult, rangesFromDiff, type CheckResult, type LineRanges } from "./checker.ts";
import { git, gitBytes } from "./git.ts";
import { t } from "./i18n.ts";
import { languageOf, relativeToRoot, type ProjectPaths } from "./paths.ts";
import type { Compiled } from "./resolve.ts";

/**
 * ステージした（追加・変更・名前を変えた）ファイル。root からの相対パス。git の外なら null。
 * -z で受け取り、日本語などのファイル名が引用符と \ の形に変わらないようにする
 */
function stagedFiles(root: string): string[] | null {
  const names = git(root, ["diff", "--cached", "--name-only", "--relative", "--diff-filter=ACMR", "-z"]);
  return names.status === 0 ? names.stdout.split("\0").filter(Boolean) : null;
}

/**
 * ステージした中身で、HEAD から変えた行の範囲（最初のコミット前は、ステージしたものがすべて新しい）。
 * パスは字句どおりに渡す（[id].tsx のような名前が、ほかのファイルにも当たるパターンとして読まれないように）
 */
export function stagedLineRanges(root: string, relFile: string): LineRanges {
  const diff = git(root, [
    "--literal-pathspecs",
    "diff",
    "--cached",
    "-U0",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--",
    relFile,
  ]);
  return diff.status === 0 ? rangesFromDiff(diff.stdout) : "all";
}

/** ステージした中身を、dir の同じ相対パスに書き出す。書き出せなかったファイルを返す */
function writeStagedContent(root: string, files: string[], dir: string): string[] {
  const unreadable: string[] = [];
  for (const rel of files) {
    const dest = path.resolve(dir, rel);
    // git が返したパスでも、書き出す先は dir の内側に限る
    if (relativeToRoot(dir, dest) === null) {
      unreadable.push(rel);
      continue;
    }
    const blob = gitBytes(root, ["cat-file", "blob", `:./${rel}`]);
    if (blob.status !== 0) {
      unreadable.push(rel);
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, blob.stdout);
  }
  return unreadable;
}

/**
 * コミットされる中身（ステージしたもの）を検査し、HEAD から変えた行の指摘だけを返す（pre-commit 用）。
 * 作業ツリーにしかない変更と、追跡していないファイルは見ない。読めないものがあれば errors に書く
 */
export function checkStaged(paths: ProjectPaths, compiled: Compiled): CheckResult {
  const files = stagedFiles(paths.root);
  if (files === null) {
    const result = emptyResult();
    result.errors.push(t("staged.err.notGit"));
    return result;
  }
  const targets = files.filter((f) => languageOf(f) !== null);
  if (targets.length === 0) return emptyResult();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "torus-staged-")));
  try {
    const unreadable = writeStagedContent(paths.root, targets, dir);
    const readable = targets.filter((f) => !unreadable.includes(f));
    const result =
      readable.length > 0
        ? check(paths, compiled, {
            paths: readable,
            snapshot: { dir, changedLines: (file) => stagedLineRanges(paths.root, file) },
          })
        : emptyResult();
    if (unreadable.length > 0) result.errors.push(t("staged.err.unreadable", { list: unreadable.join(", ") }));
    return result;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
