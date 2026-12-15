import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { t } from "./i18n.ts";
import { PLUGIN_ROOT } from "./paths.ts";
import { asPlain, isPlain } from "./shape.ts";

/**
 * ast-grep を動かし、その結果を読む。検査できなかったとき（時間切れ・起動の失敗・読めない出力）は、黙って捨てずに理由を返す
 */

const MS_PER_SECOND = 1000;

// *.min.js は圧縮して生成したもの
const EXCLUDE_GLOBS = [
  ...["node_modules", ".git", "dist", "build", ".venv", "venv", "__pycache__", ".torus"].map((d) => `!**/${d}/**`),
  "!**/*.min.js",
];

/**
 * ビルドの出力（Rust・Java の target）と、複製した依存（Go の vendor）。隣に目印のファイルがあるときだけ外す
 * （同じ名前のディレクトリに置いた自前のコードは、必須の検査ごと外れないようにする）
 */
export const BUILD_OUTPUT_MARKERS = new Map([
  ["target", ["Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts"]],
  ["vendor", ["go.mod"]],
]);

/** ast-grep の実行ファイル（プラグインに同梱したものがあればそれ） */
export function astGrepBin(): string {
  const local = path.join(PLUGIN_ROOT, "node_modules", ".bin", "ast-grep");
  return fs.existsSync(local) ? local : "ast-grep";
}

/** ast-grep の JSON の出力の1件 */
export interface RawMatch {
  ruleId: string;
  severity?: string;
  message?: string;
  note?: string;
  file: string;
  text: string;
  range: { start: { line: number; column: number }; end: { line: number } };
  metadata?: { principle?: string };
}

/** ast-grep の実行の結果から、検査できなかった理由を返す（最後まで動いたなら null） */
export function scanFailure(run: SpawnSyncReturns<string>, timeoutMs: number): string | null {
  if (run.error) {
    const timedOut = (run.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    if (timedOut) return t("checker.err.timeout", { seconds: String(Math.ceil(timeoutMs / MS_PER_SECOND)) });
    return t("checker.err.spawn", { message: run.error.message });
  }
  // 0 は指摘なし、1 は指摘あり。それ以外（シグナルで止まった null を含む）は失敗
  if (run.status !== 0 && run.status !== 1) {
    return t("checker.err.failed", { status: String(run.status), stderr: (run.stderr ?? "").trim() });
  }
  return null;
}

function optionalString(v: unknown): boolean {
  return v === undefined || typeof v === "string";
}

/** ast-grep の出力の1件として使える形か（違う版の ast-grep などで形が変わっていたら、読めない行に数える） */
function isRawMatch(v: unknown): v is RawMatch {
  if (!isPlain(v) || typeof v.ruleId !== "string" || typeof v.file !== "string" || typeof v.text !== "string") return false;
  if (!optionalString(v.severity) || !optionalString(v.message) || !optionalString(v.note)) return false;
  if (v.metadata !== undefined && !(isPlain(v.metadata) && optionalString(v.metadata.principle))) return false;
  const range = asPlain(v.range);
  const start = asPlain(range.start);
  const end = asPlain(range.end);
  return typeof start.line === "number" && typeof start.column === "number" && typeof end.line === "number";
}

/** ast-grep の JSON の出力（1行に1件）を読む。読めなかった行の数も返す（その行の指摘は確かめられていない） */
export function parseScanOutput(stdout: string): { matches: RawMatch[]; unreadable: number } {
  const matches: RawMatch[] = [];
  let unreadable = 0;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      unreadable++;
      continue;
    }
    if (isRawMatch(parsed)) matches.push(parsed);
    else unreadable++;
  }
  return { matches, unreadable };
}

/** プロジェクト直下のビルドの出力・依存は、ast-grep に読ませない（入れ子のものは結果から除く） */
function buildOutputGlobs(root: string): string[] {
  return [...BUILD_OUTPUT_MARKERS]
    .filter(([, markers]) => markers.some((m) => fs.existsSync(path.join(root, m))))
    .map(([dir]) => `!${dir}/**`);
}

/** ast-grep の出力を受け取る上限（大きなプロジェクト全体の検査でも収まる大きさ） */
const SCAN_MAX_BUFFER = 256 * 1024 * 1024;

/** ast-grep を動かすときの指定 */
export interface ScanRequest {
  sgconfig: string;
  root: string;
  sourceDir: string;
  targets: string[];
  timeoutMs: number;
}

/** ast-grep を動かす。対象は -- の後ろに置き、- で始まる名前のファイルをオプションとして読ませない */
export function runAstGrep(req: ScanRequest): SpawnSyncReturns<string> {
  const args = ["scan", "-c", req.sgconfig, "--json=stream", "--include-metadata", "--inspect", "summary"];
  for (const g of [...EXCLUDE_GLOBS, ...buildOutputGlobs(req.root)]) args.push("--globs", g);
  if (req.targets.length > 0) args.push("--", ...req.targets);
  return spawnSync(astGrepBin(), args, {
    cwd: req.sourceDir,
    encoding: "utf8",
    maxBuffer: SCAN_MAX_BUFFER,
    timeout: req.timeoutMs,
  });
}
