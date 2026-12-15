import fs from "node:fs";
import path from "node:path";
import { fingerprintOf } from "./fingerprint.ts";
import { git } from "./git.ts";
import { t } from "./i18n.ts";
import { matchesAny, matchesGlob } from "./glob.ts";
import { SEVERITIES, type Severity } from "./packs.ts";
import { BUILD_OUTPUT_MARKERS, parseScanOutput, runAstGrep, scanFailure, type RawMatch } from "./scan.ts";
import { isOneOf } from "./shape.ts";
import { languageOf, relativeToRoot, type Language, type ProjectPaths } from "./paths.ts";
import type { Compiled } from "./resolve.ts";

/** 既存の取り込み先（scripts/test-rules.ts など）のために、ここからも出す */
export { astGrepBin } from "./scan.ts";

export interface Finding {
  ruleId: string;
  principle: string;
  severity: Severity;
  blocking: boolean;
  file: string;
  line: number;
  endLine: number;
  column: number;
  message: string;
  note?: string;
  snippet: string;
  fingerprint: string;
}
export interface Waiver {
  finding: Finding;
  reason: string;
}
/** 変更行の範囲。"all" は全行（追跡していないファイルなど）、null は git の外 */
export type LineRanges = [number, number][] | "all" | null;
/** プロジェクトの外に書き出した中身（ステージした中身など）を検査するときの指定 */
export interface Snapshot {
  /** 書き出した場所。paths と指摘の file は、ここからの相対パス */
  dir: string;
  /** その中身で変えた行の範囲（diffBase の代わりに使う） */
  changedLines: (relFile: string) => LineRanges;
}
export interface CheckOptions {
  paths?: string[];
  diffBase?: string;
  snapshot?: Snapshot;
  /** ast-grep を待つ上限（ミリ秒）。超えたら止め、検査できなかったことを errors に入れる */
  timeoutMs?: number;
}

/** 検査を待つ既定の上限（プロジェクト全体の検査でも終わる長さ） */
export const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * フックの中の検査を待つ上限。hooks.json の上限（PreToolUse 20 秒、PostToolUse 30 秒）より短くし、
 * Claude Code に打ち切られる前に「検査できなかった」と知らせる余裕を残す
 */
export const HOOK_CHECK_TIMEOUT_MS = 15 * 1000;
export interface CheckResult {
  findings: Finding[];
  waived: Waiver[];
  invalidAllows: Finding[];
  filesScanned: number;
  /** 検査を最後まで実行できなかった理由。あれば、違反がないことは確かめられていない */
  errors: string[];
  /** 検査はできたが、知らせておくこと（git の外なので差分で絞り込まなかった、など） */
  notes: string[];
}

const SEVERITY_ORDER: Record<string, number> = { error: 0, warning: 1, info: 2, hint: 3 };
const EXCLUDED_DIR_RE = /(^|\/)(node_modules|\.git|dist|build|\.venv|venv|__pycache__|\.torus)\//;
const GENERATED_FILE_RE = /\.min\.js$/;

const ID_RE = "[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*";
const ALLOW_RE = new RegExp(`torus-allow\\s+(${ID_RE}(?:\\s*,\\s*${ID_RE})*)(?:\\s*[:：]\\s*(.*))?`);

/** git diff -U0 の出力から、新しい側で変えた行の範囲を取り出す（削除だけの塊は含めない） */
export function rangesFromDiff(diff: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) ranges.push([start, start + count - 1]);
  }
  return ranges;
}

/** git diff の変更行の範囲。追跡されていないファイルは "all"、git リポジトリでなければ null */
export function changedLineRanges(root: string, base: string, relFile: string): LineRanges {
  if (git(root, ["rev-parse", "--is-inside-work-tree"]).status !== 0) return null;
  // パスは字句どおりに渡す（[id].tsx のような名前が、ほかのファイルにも当たるパターンとして読まれないように）
  if (git(root, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", relFile]).status !== 0) return "all";
  const diff = git(root, ["--literal-pathspecs", "diff", "-U0", "--no-color", "--no-ext-diff", base, "--", relFile]);
  // 基準のコミットがない（最初のコミット前）など、差分を取れないときは絞り込まない
  if (diff.status !== 0) return "all";
  return rangesFromDiff(diff.stdout);
}

/** before より多く現れた指紋の指摘だけを返す（多重集合の差） */
export function diffFingerprints(before: string[], after: Finding[]): Finding[] {
  const remaining = new Map<string, number>();
  for (const fp of before) remaining.set(fp, (remaining.get(fp) ?? 0) + 1);
  const added: Finding[] = [];
  for (const f of after) {
    const n = remaining.get(f.fingerprint) ?? 0;
    if (n > 0) remaining.set(f.fingerprint, n - 1);
    else added.push(f);
  }
  return added;
}


function compareFindings(a: Finding, b: Finding): number {
  return (
    Number(b.blocking) - Number(a.blocking) ||
    (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) ||
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.column - b.column
  );
}

/** relFile が、目印のファイルのあるビルドの出力・依存のディレクトリの中にあるか（cache はディレクトリごとの判定） */
function inBuildOutput(root: string, relFile: string, cache: Map<string, boolean>): boolean {
  const parts = relFile.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    const markers = BUILD_OUTPUT_MARKERS.get(parts[i]);
    if (!markers) continue;
    const parent = parts.slice(0, i).join("/");
    const key = `${parent}/${parts[i]}`;
    let hit = cache.get(key);
    if (hit === undefined) {
      hit = markers.some((m) => fs.existsSync(path.join(root, parent, m)));
      cache.set(key, hit);
    }
    if (hit) return true;
  }
  return false;
}

/**
 * 対象に合う ast-grep の設定。すべて同じ言語のファイルなら、その言語のルールだけの設定（ルールがなければ null）。
 * ディレクトリや複数の言語が混ざるとき（kinds が空ならプロジェクト全体）は、全体の設定
 */
function sgconfigFor(compiled: Compiled, kinds: Set<Language | "dir">): string | null {
  if (kinds.size !== 1) return compiled.sgconfig;
  const [kind] = kinds;
  return kind === "dir" ? compiled.sgconfig : (compiled.sgconfigs[kind] ?? null);
}

type AllowVerdict = { kind: "none" } | { kind: "invalid" } | { kind: "waived"; reason: string };

/** その行か直前の行の torus-allow を調べる */
function allowFor(lines: string[], finding: Finding): AllowVerdict {
  let invalid = false;
  for (const idx of [finding.line - 1, finding.line - 2]) {
    const m = ALLOW_RE.exec(lines[idx] ?? "");
    if (!m) continue;
    const ids = m[1].split(/\s*,\s*/);
    if (!ids.includes(finding.principle)) continue;
    const reason = (m[2] ?? "").replace(/\s*(\*\/|-->)\s*$/, "").trim();
    if (reason) return { kind: "waived", reason };
    invalid = true;
  }
  return invalid ? { kind: "invalid" } : { kind: "none" };
}

/** 指摘のない空の結果 */
export function emptyResult(): CheckResult {
  return { findings: [], waived: [], invalidAllows: [], filesScanned: 0, errors: [], notes: [] };
}

/** 指摘を変更行に絞るときの範囲の求め方。絞り込まないなら null（git の外で diffBase を指定したときは知らせる） */
function changedLinesSource(root: string, opts: CheckOptions, result: CheckResult): ((file: string) => LineRanges) | null {
  if (opts.snapshot) return opts.snapshot.changedLines;
  const base = opts.diffBase;
  if (base === undefined) return null;
  if (git(root, ["rev-parse", "--is-inside-work-tree"]).status !== 0) {
    result.notes.push(t("checker.note.notGit"));
    return null;
  }
  return (file) => changedLineRanges(root, base, file);
}

/** 変更行と重なる指摘だけを残す（範囲が "all" か null のファイルは、すべて残す） */
function keepChangedLines(found: Finding[], rangesOf: ((file: string) => LineRanges) | null): Finding[] {
  if (rangesOf === null) return found;
  const rangesByFile = new Map<string, LineRanges>();
  return found.filter((f) => {
    if (!rangesByFile.has(f.file)) rangesByFile.set(f.file, rangesOf(f.file));
    const ranges = rangesByFile.get(f.file);
    if (ranges === "all" || ranges === null || ranges === undefined) return true;
    return ranges.some(([from, to]) => f.line <= to && f.endLine >= from);
  });
}

/** 検査する対象（検査した中身の場所からの相対パス）と、その種類（言語かディレクトリ） */
interface ScanTargets {
  targets: string[];
  kinds: Set<Language | "dir">;
  /** パスを指定しなかった（プロジェクト全体を見る） */
  wholeProject: boolean;
}

/** 指定されたパスのうち、検査できるもの（中身の場所の内側にあり、検査できる言語のファイルかディレクトリ）を選ぶ */
function scanTargets(sourceDir: string, paths: string[] | undefined): ScanTargets {
  const scope: ScanTargets = { targets: [], kinds: new Set(), wholeProject: !paths || paths.length === 0 };
  for (const p of paths ?? []) {
    const abs = path.resolve(sourceDir, p);
    const rel = relativeToRoot(sourceDir, abs);
    if (rel === null || !fs.existsSync(abs)) continue;
    const kind = fs.statSync(abs).isFile() ? languageOf(abs) : "dir";
    if (!kind) continue;
    const target = rel === "" ? "." : rel;
    if (!scope.targets.includes(target)) scope.targets.push(target);
    scope.kinds.add(kind);
  }
  return scope;
}

/** 読んだファイルの数（ast-grep の統計から。統計がなければ指定した数、プロジェクト全体なら 0） */
function filesScannedOf(stderr: string, scope: ScanTargets): number {
  const scanned = /scannedFileCount=(\d+)/.exec(stderr);
  if (scanned) return Number(scanned[1]);
  return scope.wholeProject ? 0 : scope.targets.length;
}

type CompiledRule = Compiled["rules"][number];

/** 指摘に見せるコードの断片の長さの上限 */
const SNIPPET_MAX_LENGTH = 120;

function findingOf(raw: RawMatch, rule: CompiledRule, where: { ruleId: string; principle: string; file: string }): Finding {
  return {
    ruleId: where.ruleId,
    principle: where.principle,
    severity: isOneOf(raw.severity, SEVERITIES) ? raw.severity : rule.severity,
    blocking: rule.blocking,
    file: where.file,
    line: raw.range.start.line + 1,
    endLine: raw.range.end.line + 1,
    column: raw.range.start.column + 1,
    message: raw.message ?? rule.message,
    note: raw.note ?? rule.note,
    snippet: raw.text.split("\n")[0].trim().slice(0, SNIPPET_MAX_LENGTH),
    fingerprint: fingerprintOf(where.ruleId, raw.text),
  };
}

/** 指摘を作るときに使う、検査の設定と場所 */
interface FindingContext {
  root: string;
  sourceDir: string;
  compiled: Compiled;
}

/** ast-grep の出力を指摘にする。除外するパス・生成物・ビルドの出力と、パスごとに無効にした原則に当たるものは除く */
function toFindings(matches: RawMatch[], ctx: FindingContext): Finding[] {
  const ruleById = new Map(ctx.compiled.rules.map((r) => [r.id, r]));
  const profile = ctx.compiled.profile;
  const buildOutputCache = new Map<string, boolean>();
  const found: Finding[] = [];
  for (const raw of matches) {
    // .tsx と JavaScript には、TypeScript のルールを複製した __tsx が当たる
    const ruleId = raw.ruleId.replace(/__tsx$/, "");
    const rule = ruleById.get(ruleId);
    if (!rule) continue;
    const file = relativeToRoot(ctx.sourceDir, path.resolve(ctx.sourceDir, raw.file));
    if (file === null || EXCLUDED_DIR_RE.test(file + "/") || GENERATED_FILE_RE.test(file)) continue;
    if (inBuildOutput(ctx.root, file, buildOutputCache)) continue;
    const principle = raw.metadata?.principle ?? rule.principle;
    if (matchesAny(file, profile.exclude_paths) || matchesAny(file, rule.excludePaths)) continue;
    const overridden = Object.entries(profile.overrides.paths).some(
      ([glob, v]) => matchesGlob(file, glob) && v.disable.includes(principle),
    );
    if (overridden) continue;
    found.push(findingOf(raw, rule, { ruleId, principle, file }));
  }
  return found;
}

/** ファイルの行。読めなければ空にする（例外の torus-allow を読めないので、指摘はそのまま残る＝見逃しにはならない） */
function readLines(file: string): string[] {
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/);
  } catch {
    return [];
  }
}

/** torus-allow の例外を当てはめ、結果に振り分ける。例外は検査した中身（snapshot なら書き出した先）から読む */
function applyAllows(kept: Finding[], sourceDir: string, result: CheckResult): void {
  const linesByFile = new Map<string, string[]>();
  for (const f of kept) {
    if (!linesByFile.has(f.file)) linesByFile.set(f.file, readLines(path.join(sourceDir, f.file)));
    const verdict = allowFor(linesByFile.get(f.file) ?? [], f);
    if (verdict.kind === "waived") {
      result.waived.push({ finding: f, reason: verdict.reason });
      continue;
    }
    result.findings.push(f);
    if (verdict.kind === "invalid") result.invalidAllows.push(f);
  }
  result.findings.sort(compareFindings);
  result.invalidAllows.sort(compareFindings);
  result.waived.sort((a, b) => compareFindings(a.finding, b.finding));
}

/** ast-grep で検査し、除外・差分での絞り込み・torus-allow の例外を適用した結果を返す */
export function check(paths: ProjectPaths, compiled: Compiled, opts: CheckOptions = {}): CheckResult {
  const result = emptyResult();
  const root = paths.root;
  // 中身を読む場所。ふだんはプロジェクトそのもの、snapshot のときは書き出した先
  const sourceDir = opts.snapshot?.dir ?? root;
  const scope = scanTargets(sourceDir, opts.paths);
  if (!scope.wholeProject && scope.targets.length === 0) return result;
  const sgconfig = sgconfigFor(compiled, scope.kinds);
  // その言語のルールがひとつもなければ（古い版のパックの .rs など）、ast-grep を動かさない
  if (sgconfig === null) return result;

  const timeoutMs = opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const run = runAstGrep({ sgconfig, root, sourceDir, targets: scope.targets, timeoutMs });
  const failure = scanFailure(run, timeoutMs);
  if (failure !== null) {
    result.errors.push(failure);
    return result;
  }
  result.filesScanned = filesScannedOf(run.stderr ?? "", scope);
  const output = parseScanOutput(run.stdout);
  // 読めなかった行の指摘は確かめられていないので、違反がないとは言えない
  if (output.unreadable > 0) result.errors.push(t("checker.err.unreadable", { count: String(output.unreadable) }));
  const found = toFindings(output.matches, { root, sourceDir, compiled });
  const kept = found.length > 0 ? keepChangedLines(found, changedLinesSource(root, opts, result)) : found;
  applyAllows(kept, sourceDir, result);
  return result;
}
