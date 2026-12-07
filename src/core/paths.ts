import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** このパッケージ（＝ Claude Code プラグイン）のルート。src/core/ から2つ上 */
export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const BUNDLED_PACKS_DIR = path.join(PLUGIN_ROOT, "packs");

/** 検査できる言語（原則の applies_when.languages に書く名前） */
export type Language = "typescript" | "javascript" | "python" | "rust" | "go" | "java";

/** 検査できる拡張子と言語。JavaScript は TypeScript のルールで検査する（resolve.ts の LANGUAGE_GLOBS） */
export const LANGUAGE_BY_EXT: Record<string, Language> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescript",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
};

/** 拡張子から言語を返す。検査できない言語なら null */
export function languageOf(file: string): Language | null {
  return LANGUAGE_BY_EXT[path.extname(file).toLowerCase()] ?? null;
}

export interface ProjectPaths {
  root: string;
  torusDir: string;
  profile: string;
  lock: string;
  packsDir: string;
  cacheDir: string;
  sessionsDir: string;
  ledger: string;
  decisions: string;
  auditHistory: string;
}

/** torusDir を指定すると、プロジェクトの外に設定を置ける（評価で使う） */
export function projectPaths(root: string, torusDir = path.join(root, ".torus")): ProjectPaths {
  const absRoot = path.resolve(root);
  const absTorus = path.resolve(torusDir);
  return {
    root: absRoot,
    torusDir: absTorus,
    profile: path.join(absTorus, "profile.yaml"),
    lock: path.join(absTorus, "lock.json"),
    packsDir: path.join(absTorus, "packs"),
    cacheDir: path.join(absTorus, "cache"),
    sessionsDir: path.join(absTorus, "cache", "sessions"),
    ledger: path.join(absTorus, "ledger.jsonl"),
    decisions: path.join(absTorus, "decisions.md"),
    auditHistory: path.join(absTorus, "audit-history.jsonl"),
  };
}

/** start から親へたどり、.torus/profile.yaml がある場所を探す */
export function findProjectRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".torus", "profile.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** プロジェクトルートからの相対パス（区切りは常に /）。外側なら null */
export function relativeToRoot(root: string, file: string): string | null {
  const rel = path.relative(root, path.resolve(root, file));
  // "..foo" のように .. で始まる名前は中にある
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

/**
 * 1つのファイル名・フォルダ名として使えるか（区切り文字と制御文字を含まず、. や .. でない）。
 * パックや設定に書かれた名前を、パスの一部に使う前に確かめる
 */
export function isPlainName(name: string): boolean {
  return name !== "." && name !== ".." && /^[^/\\\u0000-\u001f]+$/.test(name);
}

/** isPlainName で拒んだときにエラー文に添える説明 */
export const PLAIN_NAME_HINT = "区切り文字（/ \\）・制御文字・「.」「..」は使えません";

/** ast-grep の実行ファイル。プラグインの node_modules にあればそれ、なければ PATH の ast-grep */
export function astGrepBin(): string {
  const local = path.join(PLUGIN_ROOT, "node_modules", ".bin", "ast-grep");
  return fs.existsSync(local) ? local : "ast-grep";
}

/** PATH から name の実行ファイルを探す（見つからなければ null） */
function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter((d) => d !== "")) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 使う ast-grep の実体を表す文字列。同じフォルダに package.json があればその名前と版（npm で入れたもの）、
 * なければ実体の場所・大きさ・更新時刻。ast-grep を入れ替えると変わるので、キャッシュの入力に入れ、
 * 読めないルールを新しい ast-grep で確かめ直す。見つからなければ "none"
 */
export function astGrepIdentity(): string {
  const bin = astGrepBin();
  const file = path.isAbsolute(bin) ? bin : findOnPath(bin);
  if (file === null) return "none";
  try {
    const real = fs.realpathSync(file);
    const pkg = path.join(path.dirname(real), "package.json");
    if (fs.existsSync(pkg)) {
      const { name, version } = JSON.parse(fs.readFileSync(pkg, "utf8")) as { name?: unknown; version?: unknown };
      return `${String(name)}@${String(version)}`;
    }
    const stat = fs.statSync(real);
    return `${real}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "none";
  }
}

/** p がシンボリックリンクではない、本物のフォルダか */
export function isRealDir(p: string): boolean {
  const stat = fs.lstatSync(p, { throwIfNoEntry: false });
  return stat !== undefined && stat.isDirectory();
}

/**
 * base の下の rel（/ 区切り）のフォルダを用意して返す。途中や最後に、フォルダでないもの（ファイル・シンボリックリンクなど）が
 * あれば消して作り直す。torus が自分で作る場所（.torus/cache とその中）だけに使う。そこにほかの種類のものがあるのは、
 * 持ち込まれたか壊れたもので、残すと書き込みが毎回失敗するか、リンクの先（キャッシュの外）に書いてしまう
 */
export function ensureOwnDir(base: string, rel: string): string {
  let current = base;
  for (const part of rel.split("/").filter((p) => p !== "")) {
    current = path.join(current, part);
    if (isRealDir(current)) continue;
    fs.rmSync(current, { recursive: true, force: true });
    fs.mkdirSync(current, { recursive: true });
  }
  return current;
}

/** torus が自分で作るファイル（キャッシュの中）を書く。同じ名前のフォルダがあれば、消してから置く */
export function writeOwnFile(file: string, content: string): void {
  if (isRealDir(file)) fs.rmSync(file, { recursive: true, force: true });
  writeFileAtomic(file, content);
}

/** 書き込みが途中で途切れても壊れたファイルが残らないように、一時ファイル経由で置き換える */
export function writeFileAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/**
 * シンボリックリンクのファイルを読もうとした。リンクの先はリポジトリの外（ホームの秘密のファイルなど）を指せるので、
 * その中身を表示やエラーの文に出さないよう、先を読まずに止める
 */
export class SymlinkError extends Error {
  readonly file: string;
  constructor(file: string, advice: string) {
    super(`${path.basename(file)} がシンボリックリンクです（リンクの先は読みません。${advice}）`);
    this.name = "SymlinkError";
    this.file = file;
  }
}

/** ファイルの中身を読む。シンボリックリンクなら、リンクの先を読まずに SymlinkError を投げる（advice は直し方） */
export function readFileNoLink(file: string, advice: string): string {
  if (fs.lstatSync(file).isSymbolicLink()) throw new SymlinkError(file, advice);
  return fs.readFileSync(file, "utf8");
}
