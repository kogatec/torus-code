import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git } from "./git.ts";
import { t } from "./i18n.ts";
import { matchesAny, matchesGlob } from "./glob.ts";
import type { Severity } from "./packs.ts";
import { languageOf, PLUGIN_ROOT, relativeToRoot, type Language, type ProjectPaths } from "./paths.ts";
import type { Compiled } from "./resolve.ts";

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
}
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
// *.min.js は圧縮して生成したもの
const EXCLUDE_GLOBS = [
  ...["node_modules", ".git", "dist", "build", ".venv", "venv", "__pycache__", ".torus"].map((d) => `!**/${d}/**`),
  "!**/*.min.js",
];
const EXCLUDED_DIR_RE = /(^|\/)(node_modules|\.git|dist|build|\.venv|venv|__pycache__|\.torus)\//;
const GENERATED_FILE_RE = /\.min\.js$/;
/**
 * ビルドの出力（Rust・Java の target）と、複製した依存（Go の vendor）。隣に目印のファイルがあるときだけ外す
 * （同じ名前のディレクトリに置いた自前のコードは、必須の検査ごと外れないようにする）
 */
const BUILD_OUTPUT_MARKERS = new Map([
  ["target", ["Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts"]],
  ["vendor", ["go.mod"]],
]);

const ID_RE = "[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*";
const ALLOW_RE = new RegExp(`torus-allow\\s+(${ID_RE}(?:\\s*,\\s*${ID_RE})*)(?:\\s*[:：]\\s*(.*))?`);

export function astGrepBin(): string {
  const local = path.join(PLUGIN_ROOT, "node_modules", ".bin", "ast-grep");
  return fs.existsSync(local) ? local : "ast-grep";
}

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

interface RawMatch {
  ruleId: string;
  severity?: string;
  message?: string;
  note?: string;
  file: string;
  text: string;
  range: { start: { line: number; column: number }; end: { line: number } };
  metadata?: { principle?: string };
}

function fingerprintOf(ruleId: string, text: string): string {
  return crypto
    .createHash("sha1")
    .update(ruleId + "\0" + text.replace(/\s+/g, " ").trim())
    .digest("hex")
    .slice(0, 12);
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

/** プロジェクト直下のビルドの出力・依存は、ast-grep に読ませない（入れ子のものは結果から除く） */
function buildOutputGlobs(root: string): string[] {
  return [...BUILD_OUTPUT_MARKERS]
    .filter(([, markers]) => markers.some((m) => fs.existsSync(path.join(root, m))))
    .map(([dir]) => `!${dir}/**`);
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

/** ast-grep で検査し、除外・差分での絞り込み・torus-allow の例外を適用した結果を返す */
export function check(paths: ProjectPaths, compiled: Compiled, opts: CheckOptions = {}): CheckResult {
  const result = emptyResult();
  const root = paths.root;
  // 中身を読む場所。ふだんはプロジェクトそのもの、snapshot のときは書き出した先
  const sourceDir = opts.snapshot?.dir ?? root;
  const targets: string[] = [];
  const kinds = new Set<Language | "dir">();
  let wholeProject = true;
  if (opts.paths && opts.paths.length > 0) {
    wholeProject = false;
    for (const p of opts.paths) {
      const abs = path.resolve(sourceDir, p);
      const rel = relativeToRoot(sourceDir, abs);
      if (rel === null || !fs.existsSync(abs)) continue;
      const kind = fs.statSync(abs).isFile() ? languageOf(abs) : "dir";
      if (!kind) continue;
      const target = rel === "" ? "." : rel;
      if (!targets.includes(target)) targets.push(target);
      kinds.add(kind);
    }
    if (targets.length === 0) return result;
  }
  const sgconfig = sgconfigFor(compiled, kinds);
  // その言語のルールがひとつもなければ（古い版のパックの .rs など）、ast-grep を動かさない
  if (sgconfig === null) return result;

  const args = ["scan", "-c", sgconfig, "--json=stream", "--include-metadata", "--inspect", "summary"];
  for (const g of [...EXCLUDE_GLOBS, ...buildOutputGlobs(root)]) args.push("--globs", g);
  // -- の後ろに置き、- で始まる名前のファイルをオプションとして読ませない
  if (targets.length > 0) args.push("--", ...targets);
  const run = spawnSync(astGrepBin(), args, { cwd: sourceDir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (run.error) {
    result.errors.push(t("checker.err.spawn", { message: run.error.message }));
    return result;
  }
  if (run.status !== 0 && run.status !== 1) {
    result.errors.push(t("checker.err.failed", { status: String(run.status), stderr: (run.stderr ?? "").trim() }));
    return result;
  }
  const scanned = /scannedFileCount=(\d+)/.exec(run.stderr ?? "");
  result.filesScanned = scanned ? Number(scanned[1]) : wholeProject ? 0 : targets.length;

  const ruleById = new Map(compiled.rules.map((r) => [r.id, r]));
  const profile = compiled.profile;
  const buildOutputCache = new Map<string, boolean>();
  const found: Finding[] = [];
  for (const line of run.stdout.split("\n")) {
    if (!line.trim()) continue;
    let raw: RawMatch;
    try {
      raw = JSON.parse(line) as RawMatch;
    } catch {
      continue;
    }
    // .tsx と JavaScript には、TypeScript のルールを複製した __tsx が当たる
    const ruleId = raw.ruleId.replace(/__tsx$/, "");
    const rule = ruleById.get(ruleId);
    if (!rule) continue;
    const file = relativeToRoot(sourceDir, path.resolve(sourceDir, raw.file));
    if (file === null || EXCLUDED_DIR_RE.test(file + "/") || GENERATED_FILE_RE.test(file)) continue;
    if (inBuildOutput(root, file, buildOutputCache)) continue;
    const principle = raw.metadata?.principle ?? rule.principle;
    if (matchesAny(file, profile.exclude_paths) || matchesAny(file, rule.excludePaths)) continue;
    const overridden = Object.entries(profile.overrides.paths).some(
      ([glob, v]) => matchesGlob(file, glob) && v.disable.includes(principle),
    );
    if (overridden) continue;
    found.push({
      ruleId,
      principle,
      severity: (raw.severity ?? rule.severity) as Severity,
      blocking: rule.blocking,
      file,
      line: raw.range.start.line + 1,
      endLine: raw.range.end.line + 1,
      column: raw.range.start.column + 1,
      message: raw.message ?? rule.message,
      note: raw.note ?? rule.note,
      snippet: raw.text.split("\n")[0].trim().slice(0, 120),
      fingerprint: fingerprintOf(ruleId, raw.text),
    });
  }

  const kept = found.length > 0 ? keepChangedLines(found, changedLinesSource(root, opts, result)) : found;

  // torus-allow も、検査した中身（snapshot なら書き出した先）から読む
  const linesByFile = new Map<string, string[]>();
  const linesOf = (file: string): string[] => {
    let lines = linesByFile.get(file);
    if (!lines) {
      try {
        lines = fs.readFileSync(path.join(sourceDir, file), "utf8").split(/\r?\n/);
      } catch {
        lines = [];
      }
      linesByFile.set(file, lines);
    }
    return lines;
  };
  for (const f of kept) {
    const verdict = allowFor(linesOf(f.file), f);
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
  return result;
}
