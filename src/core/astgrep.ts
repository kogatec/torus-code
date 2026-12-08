import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { digestFolder, readSignedFile, writeSignedFile } from "./cache.ts";
import type { Pack } from "./packs.ts";
import { astGrepBin, isRealDir, relativeToRoot, type Language } from "./paths.ts";

/** ファイルの言語ごとに当てるルールの言語（TypeScript のルールは Tsx 用にも複製し、.tsx と JavaScript が使う） */
const RULE_LANGUAGES: Record<Language, string[]> = {
  typescript: ["TypeScript", "Tsx"],
  javascript: ["Tsx"],
  python: ["Python"],
  rust: ["Rust"],
  go: ["Go"],
  java: ["Java"],
};

/**
 * JavaScript（JSX を含む）は Tsx として読み、TypeScript のルールを当てる。Tsx の構文解析は JavaScript の構文を
 * すべて読めるので、JavaScript 用のルールを別に持たずに済む。パックが javascript を宣言しているときだけ有効にする
 * （プロジェクトに複製した古い版のパックでは、プラグインを更新しても .js を検査しない）
 */
const JAVASCRIPT_GLOBS = ["*.js", "*.mjs", "*.cjs", "*.jsx"];

/**
 * 1つのパックのルールを当てる ast-grep の設定。ast-grep は読めないルールが1本でもあると設定ごと失敗するので、
 * パックごとに別に動かし、1つのパックの壊れたルールが、ほかのパック（中核の必須ルール）の検査を止めないようにする
 */
export interface AstGrepRun {
  pack: string;
  /** そのパックのすべてのルールを当てる設定（ディレクトリや複数の言語をまとめて検査するとき） */
  sgconfig: string;
  /** ファイルの言語ごとの設定。その言語のルールだけを読み込むので速い。ルールのない言語は含まない */
  sgconfigs: Partial<Record<Language, string>>;
}

/** 書き出す、有効なルール（compile が決めたもの） */
export interface RuleToWrite {
  id: string;
  pack: string;
  language: string;
  principle: string;
  severity: string;
}

/** ast-grep が読めずに外したルール（そのルールの言語を検査するときは、check が errors で知らせる） */
export interface BrokenRule {
  pack: string;
  id: string;
  /** パックに書かれたルールの言語（TypeScript・Python など） */
  language: string;
  reason: string;
}

/** 書き出しの結果 */
export interface AstGrepSetup {
  /** 書き出したフォルダ（<cacheDir>/sg-<tag>）。runs の設定は、すべてこの中の packs/ にある */
  dir: string;
  /** dir/packs の中身のハッシュ（digestFolder）。使う前に照合し、書き換えられていれば使わない */
  digest: string;
  runs: AstGrepRun[];
  brokenRules: BrokenRule[];
}

/** 設定のフォルダ名（sg-<tag>）と、setup.json に印を付ける鍵（鍵がなければ使い回さず、毎回書き直す） */
export interface SgFolder {
  tag: string;
  key: Buffer | null;
}

/**
 * setup.json に書く、1つのパックの設定。パスは書かず、読むときに今のフォルダから組み立てる
 * （プロジェクトのフォルダを移しても、移した先の設定を指せるように）
 */
interface SavedRun {
  pack: string;
  /** ファイルの言語ごとの設定を作った言語 */
  languages: Language[];
}

/**
 * setup.json の中身（鍵の印を付け、フォルダ名と packs/ の中身のハッシュが合うときだけ使い回す）。tag は、どの入力から
 * 書いたかを示す（同じ鍵で書いた別のプロジェクトのフォルダを持ち込まれても、tag が違うので使わない）
 */
interface SavedSetup {
  tag: string;
  digest: string;
  runs: SavedRun[];
  brokenRules: BrokenRule[];
}

/**
 * キャッシュに書くルールの設定。指摘の原則（metadata.principle）は、そのルールを参照する原則にそろえる。
 * ルール側の値はパックの作者が自由に書けるので、そのままだと副スタイルのルールが中核の必須原則を名乗れてしまう
 */
function compiledRuleConfig(base: Record<string, unknown>, rule: RuleToWrite): Record<string, unknown> {
  const metadata = { ...(base.metadata as Record<string, unknown> | undefined), principle: rule.principle };
  return { ...base, severity: rule.severity, metadata };
}

/** ast-grep を起動する。起動できない（見つからない・別プロセスの起動が許されていない）ときは null */
function runAstGrep(args: string[]): { status: number | null; stderr: string } | null {
  try {
    const run = spawnSync(astGrepBin(), args, { encoding: "utf8" });
    return run.error === undefined ? { status: run.status, stderr: run.stderr } : null;
  } catch {
    // node の permission model などでは、起動そのものが例外になる
    return null;
  }
}

/** ast-grep のエラーの文にある、読めなかったルールのファイル */
const CANNOT_PARSE_RE = /Cannot parse rule (.+\.ya?ml)\s*$/m;
/** 設定のフォルダの中のルールのファイル（rules/<言語>/<ID>.yml。TypeScript のルールの Tsx 用の複製は <ID>__tsx.yml） */
const RULE_FILE_RE = /^rules\/[^/]+\/(.+?)(?:__tsx)?\.ya?ml$/;

/**
 * 書き出した1つのパックの設定を ast-grep に一度読ませる。読めれば null。読めなければ、読めなかったルールの ID
 * （エラーの文から分からない・設定のフォルダの外を指すときは null）と理由。ast-grep を起動できない・終了コードがない
 * （シグナルで止まった）ときは確かめられないので null（ルールは外さず、検査のときに、そのパックの検査を実行できない
 * エラーとして知らせる）
 */
function loadFailure(packDir: string): { ruleId: string | null; reason: string } | null {
  const empty = path.join(packDir, "empty");
  fs.mkdirSync(empty);
  const run = runAstGrep(["scan", "-c", path.join(packDir, "sgconfig.yml"), empty]);
  fs.rmSync(empty, { recursive: true, force: true });
  if (run === null || run.status === null || run.status === 0) return null;
  const reason = `ast-grep が読めません：${run.stderr.trim().split("\n").at(-1) ?? ""}`;
  const file = CANNOT_PARSE_RE.exec(run.stderr)?.[1];
  const rel = file === undefined ? null : relativeToRoot(packDir, file);
  const ruleId = rel === null ? null : (RULE_FILE_RE.exec(rel)?.[1] ?? null);
  return { ruleId, reason };
}

/** そのルールが当たるファイルの言語（TypeScript のルールは Tsx 用の複製も当たる） */
export function fileLanguagesOf(ruleLanguage: string): Language[] {
  const written = ruleLanguage === "TypeScript" ? ["TypeScript", "Tsx"] : [ruleLanguage];
  return (Object.keys(RULE_LANGUAGES) as Language[]).filter((lang) => RULE_LANGUAGES[lang].some((l) => written.includes(l)));
}

/**
 * 1つのパックのルールと設定を packDir に書く。ルールは言語ごとのディレクトリに分け、全体の設定のほかに、
 * ファイルの言語ごとの設定も作る。返すのは、ファイルの言語ごとの設定を作った言語。
 * 設定の ruleDirs には、ルールのフォルダではなくファイルを1つずつ書く。フォルダを書くと、ast-grep はフォルダを歩くときに
 * プロジェクトやリポジトリの .ignore・.gitignore も読み、git では正しくても ast-grep が読めない行（{ など）が1行あるだけで
 * 検査ごと失敗した（フックは、どのパックも検査できないと止めずに通すので、その1行で必須の検査を外せた）
 */
function writePackConfig(packDir: string, pack: Pack, rules: RuleToWrite[], javascript: boolean): Language[] {
  const present = new Set(rules.flatMap((r) => (r.language === "TypeScript" ? ["TypeScript", "Tsx"] : [r.language])));
  const ruleLanguagesFor = (lang: Language) => RULE_LANGUAGES[lang].filter((l) => present.has(l));
  const fileLanguages = (Object.keys(RULE_LANGUAGES) as Language[]).filter(
    (lang) => ruleLanguagesFor(lang).length > 0 && (lang !== "javascript" || javascript),
  );
  const rulesRoot = path.join(packDir, "rules");
  fs.mkdirSync(rulesRoot, { recursive: true });
  const configs = new Map(pack.rules.map((r) => [r.id, r.config] as const));
  // ルールの言語ごとの、書いたファイル（packDir からの相対パス）
  const filesByLanguage = new Map<string, string[]>();
  const writeRule = (language: string, id: string, config: Record<string, unknown>) => {
    // ID と言語はパックの読み込みで形を確かめているが、ファイルの場所になるので、書く直前にもフォルダの内側かを確かめる
    const rel = relativeToRoot(rulesRoot, path.join(language, `${id}.yml`));
    if (rel === null) throw new Error(`ルール ${id} の書き出し先がキャッシュの外になります（language: ${language}）`);
    const file = path.join(rulesRoot, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, YAML.stringify(config));
    filesByLanguage.set(language, [...(filesByLanguage.get(language) ?? []), `rules/${rel}`]);
  };
  for (const rule of rules) {
    const config = compiledRuleConfig(configs.get(rule.id) ?? {}, rule);
    writeRule(rule.language, rule.id, config);
    if (rule.language === "TypeScript") writeRule("Tsx", `${rule.id}__tsx`, { ...config, id: `${rule.id}__tsx`, language: "Tsx" });
  }
  const ruleFiles = (languages: string[]) => languages.flatMap((l) => filesByLanguage.get(l) ?? []);
  const languageGlobs = javascript ? { languageGlobs: { tsx: JAVASCRIPT_GLOBS } } : {};
  const all = { ruleDirs: ruleFiles([...filesByLanguage.keys()]), ...languageGlobs };
  fs.writeFileSync(path.join(packDir, "sgconfig.yml"), YAML.stringify(all));
  for (const lang of fileLanguages) {
    const config = { ruleDirs: ruleFiles(ruleLanguagesFor(lang)), ...(lang === "javascript" ? languageGlobs : {}) };
    fs.writeFileSync(path.join(packDir, `sgconfig-${lang}.yml`), YAML.stringify(config));
  }
  return fileLanguages;
}

/**
 * 1つのパックのルールと設定を packDir に書き、ast-grep に読ませる。読めないルールは1本ずつ外して書き直す
 * （ast-grep は読めないルールが1本でもあると設定ごと失敗するので、同じパックのほかのルールの検査を止めないように）。
 * どのルールか分からない失敗（ast-grep の異常終了や、エラーの文の形の違いなど）では外さず、そのまま使う
 * （外すと印付きのキャッシュに残り、入力が変わるまで外れたままになる。使えば、検査のたびに失敗として知らせる）。
 * 返すのは、ファイルの言語ごとの設定を作った言語（ルールが残らなければ null）と、外したルール
 */
function writeLoadablePack(
  packDir: string,
  pack: Pack,
  rules: RuleToWrite[],
  javascript: boolean,
): { languages: Language[] | null; broken: BrokenRule[] } {
  const broken: BrokenRule[] = [];
  let remaining = rules;
  while (remaining.length > 0) {
    fs.rmSync(packDir, { recursive: true, force: true });
    const languages = writePackConfig(packDir, pack, remaining, javascript);
    const failure = loadFailure(packDir);
    const culprit = failure === null ? undefined : remaining.find((r) => r.id === failure.ruleId);
    if (failure === null || culprit === undefined) return { languages, broken };
    broken.push({ pack: pack.id, id: culprit.id, language: culprit.language, reason: failure.reason });
    remaining = remaining.filter((r) => r !== culprit);
  }
  fs.rmSync(packDir, { recursive: true, force: true });
  return { languages: null, broken };
}

/** setup.json に書いたパックの設定から、dir の中の設定のパスを組み立てる */
function runPaths(dir: string, run: SavedRun): AstGrepRun {
  const packDir = path.join(dir, "packs", run.pack);
  return {
    pack: run.pack,
    sgconfig: path.join(packDir, "sgconfig.yml"),
    sgconfigs: Object.fromEntries(run.languages.map((lang) => [lang, path.join(packDir, `sgconfig-${lang}.yml`)])),
  };
}

function setupIn(dir: string, saved: SavedSetup): AstGrepSetup {
  return { dir, digest: saved.digest, runs: saved.runs.map((r) => runPaths(dir, r)), brokenRules: saved.brokenRules };
}

/** フォルダの中身のハッシュが digest と同じか（フォルダを読めなければ false） */
function matchesDigest(dir: string, digest: string): boolean {
  try {
    return digestFolder(dir) === digest;
  } catch {
    return false;
  }
}

/**
 * dir の setup.json に鍵の印が合い、今のフォルダ名（tag）のために書いたもので、packs/ の中身が書き出したときのまま
 * （ハッシュが合う）なら、その書き出しを返す。使い回せなければ null（印がない・合わない・別のフォルダのもの・
 * 中身が書き換えられた・形が違う・読めない）
 */
function reusableSetup(dir: string, folder: { tag: string; key: Buffer }): AstGrepSetup | null {
  const text = readSignedFile(path.join(dir, "setup.json"), folder.key);
  if (text === null) return null;
  try {
    const saved = JSON.parse(text) as SavedSetup;
    if (saved.tag !== folder.tag) return null;
    return matchesDigest(path.join(dir, "packs"), saved.digest) ? setupIn(dir, saved) : null;
  } catch {
    // 形が違う（別の版が書いたもの）
    return null;
  }
}

/** フォルダがあれば別の名前に移す（なければ何もしない。同時に別のプロセスが移した場合も含む） */
function moveAway(dir: string, to: string): void {
  try {
    fs.renameSync(dir, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** rename の置き先にすでに何かがある（中身のあるフォルダ・ファイル）ときのエラーコード */
const OCCUPIED_CODES = new Set(["ENOTEMPTY", "EEXIST", "EPERM", "ENOTDIR"]);

/** フォルダ from を to に移す。to に何かがあって置き換えられないときは false */
function tryRename(from: string, to: string): boolean {
  try {
    fs.renameSync(from, to);
    return true;
  } catch (err) {
    if (OCCUPIED_CODES.has((err as NodeJS.ErrnoException).code ?? "")) return false;
    throw err;
  }
}

/**
 * 書き終えた staging を dir に置く。dir に同じ中身（packs/ のハッシュが digest）のフォルダがすでにあれば、置かずに false
 * （同時に compile した別のプロセスが置いたばかりのものを動かすと、そのプロセスの検査が失敗する）。
 * 中身の違うフォルダ（書き換えられた・持ち込まれたかもしれない）は、別の名前に移してから置き換える
 * （消している途中のフォルダを ast-grep に読ませない）
 */
function placeFolder(dir: string, staging: string, digest: string): boolean {
  // シンボリックリンクやファイルは、同じ中身に見えても使わない（リンクの先はキャッシュの外かもしれない）
  const same = () => isRealDir(dir) && matchesDigest(path.join(dir, "packs"), digest);
  if (same()) return false;
  if (tryRename(staging, dir)) return true;
  if (same()) return false;
  const old = `${dir}.${process.pid}.old.tmp`;
  try {
    moveAway(dir, old);
    if (tryRename(staging, dir)) return true;
    if (same()) return false;
    throw new Error(`ast-grep の設定のフォルダを置けませんでした：${dir}`);
  } finally {
    fs.rmSync(old, { recursive: true, force: true });
  }
}

/** 古い版の書き出し（今のフォルダ以外の sg-…）を片付ける。書きかけ（.tmp）は、書いているプロセスが片付ける */
function removeOtherFolders(cacheDir: string, dir: string): void {
  for (const e of fs.readdirSync(cacheDir)) {
    if (e.startsWith("sg-") && e !== path.basename(dir) && !e.endsWith(".tmp")) {
      fs.rmSync(path.join(cacheDir, e), { recursive: true, force: true });
    }
  }
}

/**
 * 書き終えた staging を dir に置き（placeFolder）、古い版の書き出しを片付ける。同じ中身のフォルダがすでにあって
 * そちらを使うときは、setup.json だけを書き直す（印がない・合わないなどで使い回せなかったので）
 */
function installFolder(cacheDir: string, folder: SgFolder, staging: string, saved: SavedSetup): AstGrepSetup {
  const dir = path.join(cacheDir, `sg-${folder.tag}`);
  try {
    if (!placeFolder(dir, staging, saved.digest)) writeSignedFile(path.join(dir, "setup.json"), JSON.stringify(saved), folder.key);
    removeOtherFolders(cacheDir, dir);
  } finally {
    // 置いたあとは何も残っていない。置かなかった・失敗したときは、書きかけを残さない
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return setupIn(dir, saved);
}

/**
 * ast-grep のルールと設定を、パックごとのフォルダ（<cacheDir>/sg-<tag>/packs/<パック ID>/）に書き出す。TypeScript のルールは
 * Tsx 用にも複製する（.tsx と JavaScript が使う）。ast-grep が読めないルールは、そのルールだけを外す。
 * 同じ名前のフォルダを使い回すのは、setup.json に手元の鍵の印が合い、そのフォルダ名（tag）のために書いたもので、
 * packs/ の中身が書き出したときのままのときだけ（フォルダは手元で見えるので、鍵を知らなくても中身は書き換えられ、
 * 同じ鍵で書いた別のプロジェクトのフォルダも持ち込める）
 */
export function writeAstGrepConfig(cacheDir: string, folder: SgFolder, packs: Pack[], rules: RuleToWrite[]): AstGrepSetup {
  const dir = path.join(cacheDir, `sg-${folder.tag}`);
  const reused = folder.key === null || !isRealDir(dir) ? null : reusableSetup(dir, { tag: folder.tag, key: folder.key });
  if (reused !== null) return reused;
  // 書きかけを使わせないよう、別の名前のフォルダに書き終えてから置き換える
  const staging = `${dir}.${process.pid}.tmp`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(path.join(staging, "packs"), { recursive: true });
  const javascript = packs.some((p) => p.languages.includes("javascript"));
  const runs: SavedRun[] = [];
  const brokenRules: BrokenRule[] = [];
  for (const pack of packs) {
    const own = rules.filter((r) => r.pack === pack.id);
    if (own.length === 0) continue;
    // パックのフォルダは packs/ の下に分け、setup.json などのファイルと名前がぶつからないようにする
    const written = writeLoadablePack(path.join(staging, "packs", pack.id), pack, own, javascript);
    brokenRules.push(...written.broken);
    if (written.languages !== null) runs.push({ pack: pack.id, languages: written.languages });
  }
  const saved: SavedSetup = { tag: folder.tag, digest: digestFolder(path.join(staging, "packs")), runs, brokenRules };
  writeSignedFile(path.join(staging, "setup.json"), JSON.stringify(saved), folder.key);
  return installFolder(cacheDir, folder, staging, saved);
}
