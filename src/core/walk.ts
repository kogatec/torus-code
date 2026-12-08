import fs from "node:fs";
import path from "node:path";
import { git } from "./git.ts";
import { languageOf } from "./paths.ts";

/**
 * ast-grep にフォルダを歩かせるときに、ignore ファイル（.ignore・.gitignore・.git/info/exclude・git の全体の設定・
 * 親フォルダのもの）を読ませない引数。読ませると、リポジトリに .ignore を置くか .gitignore に書くだけで、追跡している
 * ファイルまで全体・フォルダの検査から黙って外れる（ファイルを指定した検査には、もともと効かない）。
 * ast-grep 0.45.3 では vcs が exclude と global も、dot が親フォルダの .ignore も止めるが、版による違いに備えてすべて書く
 */
export const NO_IGNORE_FILES: readonly string[] = ["dot", "vcs", "exclude", "global", "parent"].flatMap((kind) => [
  "--no-ignore",
  kind,
]);

/** git の一覧から作る glob の合計の上限（ast-grep の引数が長くなりすぎないように。超えた分は外さずに検査する） */
const MAX_GLOB_BYTES = 64 * 1024;
/** ast-grep の glob で特別な意味を持つ文字（前に \ を付けて、文字どおりに読ませる） */
const GLOB_SPECIAL_RE = /[\\*?[\]{}]/g;
/**
 * glob にしない名前の文字：改行などの制御文字と、UTF-8 として読めなかった文字（U+FFFD。glob にすると、その文字を
 * 名前に持つ別のファイルに当たりうる）。これを含むものは外さずに検査する
 */
const UNSAFE_NAME_RE = /[\u0000-\u001f\u007f�]/;
/** git status --porcelain で、無視された追跡外のものの項目の頭 */
const IGNORED_MARK = "!! ";

/**
 * フォルダを歩く検査（全体・フォルダ）で ast-grep に渡す引数。ignore ファイルは読ませない（NO_IGNORE_FILES）。
 * git の中では、. で始まる名前のフォルダも歩かせ（--no-ignore hidden。PR で src/.x/ に置くだけで検査を抜けられないように）、
 * git が無視している追跡外のもの（ビルドの出力・依存・.next・.tox などの道具のフォルダ）を --globs で外す。追跡している
 * ファイルは、.gitignore などに書かれていても外さない。名前を指定したフォルダ（targets）が git に無視されていれば、
 * その中身は外さない（指定したものは検査する）。git の外や git が使えないときは、. で始まる名前のフォルダは今までどおり
 * 歩かない（道具のフォルダを見分けられないため）
 */
export function walkArgs(root: string, targets: readonly string[], skip: (rel: string) => boolean): string[] {
  const listed = listUntrackedIgnored(root);
  if (listed === null) return [...NO_IGNORE_FILES];
  const globs = ignoredGlobs(listed, namedIgnoredDirs(root, targets, listed), skip);
  return [...NO_IGNORE_FILES, "--no-ignore", "hidden", ...globs.flatMap((glob) => ["--globs", glob])];
}

/**
 * git の一覧（root からの相対パス。フォルダは末尾が /）から、--globs の値を作る。先頭の / で root に固定し
 * （同じ名前のほかの場所のものを外さない）、フォルダは中身ごと外す。入れないもの：名前を指定した、git が無視するフォルダ
 * （namedIgnored）と重なるもの、skip に当たるもの（もともと外しているもの）、対応言語でないファイル、普通の相対パスでないもの
 */
export function ignoredGlobs(entries: readonly string[], namedIgnored: readonly string[], skip: (rel: string) => boolean): string[] {
  const globs: string[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const dir = entry.endsWith("/");
    if (!isPlainRelative(dir ? entry.slice(0, -1) : entry)) continue;
    if (skip(entry) || (!dir && languageOf(entry) === null)) continue;
    if (namedIgnored.some((named) => overlaps(entry, named))) continue;
    const glob = `!/${entry.replace(GLOB_SPECIAL_RE, "\\$&")}${dir ? "**" : ""}`;
    bytes += Buffer.byteLength(glob) + "--globs".length + 2;
    if (bytes > MAX_GLOB_BYTES) break;
    globs.push(glob);
  }
  return globs;
}

/**
 * git が無視している、追跡していないもの（git status の !!。フォルダは末尾が /）の、root からの相対パス。
 * git status は、追跡も無視もされていないフォルダの中にある無視されたものや、外側のリポジトリで追跡されていない場所の
 * ものも出す（ls-files --directory は出さない）。追跡しているファイルは入らず、追跡しているファイルを含むフォルダは
 * まとめずに1つずつ出す。入れ子のリポジトリの中は見ない。git の外や、git が失敗したときは null
 */
function listUntrackedIgnored(root: string): string[] | null {
  const prefix = git(root, ["rev-parse", "--show-prefix"]);
  if (prefix.status !== 0) return null;
  // --no-optional-locks：index に書き込まない（検査は読むだけにする）。--no-renames：1つの項目に2つのパスを出させない
  const statusArgs = ["--porcelain=v1", "-z", "--ignored=traditional", "--untracked-files=normal", "--no-renames", "--ignore-submodules=all"];
  const listing = git(root, ["--no-optional-locks", "status", ...statusArgs, "--", "."]);
  if (listing.status !== 0) return null;
  // porcelain の形では、パスはリポジトリの直下から。root（リポジトリの中のフォルダのこともある）からの相対にする
  const base = prefix.stdout.replace(/\n$/, "");
  return listing.stdout.split("\0").flatMap((record) => {
    const repoPath = record.startsWith(IGNORED_MARK) ? record.slice(IGNORED_MARK.length) : null;
    return repoPath !== null && repoPath.startsWith(base) ? [repoPath.slice(base.length)] : [];
  });
}

/**
 * 名前を指定したフォルダ（targets）のうち、git が無視するもの：一覧にフォルダとして出ているものか、その中にあるもの
 * （中身がすべて無視されたフォルダは、そのフォルダの名前が無視の指定に当たらなくても一覧に出る）と、
 * git check-ignore が無視するとしたもの
 */
function namedIgnoredDirs(root: string, targets: readonly string[], listed: readonly string[]): string[] {
  const listedDirs = listed.filter((entry) => entry.endsWith("/"));
  return targets.filter((target) => {
    if (target === "." || !isDirectory(path.join(root, target))) return false;
    return listedDirs.some((dir) => `${target}/`.startsWith(dir)) || mayBeIgnoredByGit(root, target);
  });
}

/** root の中を指す普通の相対パスか（空・.・.. の部分がなく、glob にしない文字を含まない） */
function isPlainRelative(rel: string): boolean {
  return !UNSAFE_NAME_RE.test(rel) && rel.split("/").every((part) => !["", ".", ".."].includes(part));
}

/** git の一覧のもの（フォルダは末尾が /）と、名前を指定したフォルダが重なるか（どちらかがもう一方の中にあるか、同じか） */
function overlaps(entry: string, named: string): boolean {
  return entry.startsWith(`${named}/`) || (entry.endsWith("/") && `${named}/`.startsWith(entry));
}

function isDirectory(p: string): boolean {
  return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/**
 * git が rel を無視するか。追跡しているファイルを含むフォルダでも、無視の指定に当たれば無視するとみなす（--no-index）。
 * 「無視しない」と答えたとき（終了コード 1）だけ false にし、確かめられなかったとき（git の失敗など）は、中身を外さない側に倒す
 */
function mayBeIgnoredByGit(root: string, rel: string): boolean {
  // ./ を付けて、: で始まる名前を pathspec の指定として読ませない
  return git(root, ["check-ignore", "-q", "--no-index", "--", `./${rel}`]).status !== 1;
}
