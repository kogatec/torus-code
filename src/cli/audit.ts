import fs from "node:fs";
import path from "node:path";
import { reportResult } from "../core/cloud-ops.ts";
import { check, type CheckResult, type Finding } from "../core/checker.ts";
import { SEVERITIES } from "../core/packs.ts";
import { loadCompiled } from "../core/resolve.ts";
import { t } from "../core/i18n.ts";
import { parse, out, configuredPaths, printNotices } from "./common.ts";

/** プロジェクト全体の監査（audit） */

/** 監査の履歴の1行 */
interface AuditRecord {
  ts: string;
  total: number;
  byPrinciple: Record<string, number>;
}

function readLastAudit(file: string): AuditRecord | null {
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]) as AuditRecord;
    } catch {
      // 壊れた行は飛ばして、その前を見る
    }
  }
  return null;
}

function appendAudit(file: string, record: AuditRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(record) + "\n");
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

/** 原則ごとの件数と、原則ごと・重さごとの件数 */
interface AuditCounts {
  byPrinciple: Record<string, number>;
  bySeverity: Record<string, Record<string, number>>;
}

function countFindings(findings: Finding[]): AuditCounts {
  const counts: AuditCounts = { byPrinciple: {}, bySeverity: {} };
  for (const f of findings) {
    counts.byPrinciple[f.principle] = (counts.byPrinciple[f.principle] ?? 0) + 1;
    const sev = (counts.bySeverity[f.principle] ??= {});
    sev[f.severity] = (sev[f.severity] ?? 0) + 1;
  }
  return counts;
}

/** 監査の1回分 */
interface AuditRun {
  result: CheckResult;
  record: AuditRecord;
  previous: AuditRecord | null;
  counts: AuditCounts;
  /** 検査を最後まで実行できたか（できなければ件数が不完全なので、履歴に残さず、増減も出さない） */
  complete: boolean;
}

/** 前回からの増減（前回がない・今回が不完全なら null） */
function deltaOf(run: AuditRun): number | null {
  if (!run.previous || !run.complete) return null;
  return run.record.total - run.previous.total;
}

function waivedList(result: CheckResult): { file: string; line: number; principle: string; reason: string }[] {
  return result.waived.map((w) => ({ file: w.finding.file, line: w.finding.line, principle: w.finding.principle, reason: w.reason }));
}

function invalidList(result: CheckResult): { file: string; line: number; principle: string }[] {
  return result.invalidAllows.map((f) => ({ file: f.file, line: f.line, principle: f.principle }));
}

function printAuditJson(run: AuditRun): void {
  const { result, record, previous, counts } = run;
  const byPrinciple = Object.fromEntries(
    Object.entries(counts.byPrinciple).map(([id, total]) => [id, { total, ...counts.bySeverity[id] }]),
  );
  const report = {
    ts: record.ts,
    filesScanned: result.filesScanned,
    total: record.total,
    byPrinciple,
    waived: waivedList(result),
    invalidAllows: invalidList(result),
    previous: previous ? { ts: previous.ts, total: previous.total } : null,
    delta: deltaOf(run),
    errors: result.errors,
    recorded: run.complete,
  };
  out(JSON.stringify(report, null, 2));
}

/** 原則ごとの件数を、多い順に出す。出した原則の ID を返す */
function printByPrinciple(counts: AuditCounts): string[] {
  out(t("cli.audit.byPrinciple"));
  const { byPrinciple, bySeverity } = counts;
  const ids = Object.keys(byPrinciple).sort((a, b) => byPrinciple[b] - byPrinciple[a] || a.localeCompare(b));
  if (ids.length === 0) out(t("cli.audit.none"));
  for (const id of ids) {
    const sev = SEVERITIES.filter((s) => bySeverity[id][s])
      .map((s) => `${s} ${bySeverity[id][s]}`)
      .join(" / ");
    out(t("cli.audit.principleLine", { id, count: byPrinciple[id], severities: sev }));
  }
  return ids;
}

/** 例外（torus-allow）と、理由のない例外の一覧 */
function printAllows(result: CheckResult): void {
  const waived = waivedList(result);
  out(t("cli.audit.waived", { count: waived.length }));
  for (const w of waived) out(`- ${w.file}:${w.line} [${w.principle}] ${w.reason}`);
  const invalid = invalidList(result);
  if (invalid.length) {
    out();
    out(t("cli.audit.invalid", { count: invalid.length }));
    for (const w of invalid) out(`- ${w.file}:${w.line} [${w.principle}]`);
  }
}

/** 前回からの増減（全体と、変わった原則ごと） */
function printDelta(run: AuditRun, ids: string[]): void {
  const { previous, record, counts } = run;
  if (!run.complete) {
    out(t("cli.audit.deltaIncomplete"));
    return;
  }
  if (!previous) {
    out(t("cli.audit.noPrevious"));
    return;
  }
  out(t("cli.audit.deltaTitle", { ts: previous.ts }));
  out(t("cli.audit.deltaTotal", { from: previous.total, to: record.total, delta: signed(record.total - previous.total) }));
  const all = new Set([...Object.keys(previous.byPrinciple), ...ids]);
  for (const id of [...all].sort()) {
    const d = (counts.byPrinciple[id] ?? 0) - (previous.byPrinciple[id] ?? 0);
    if (d !== 0) out(`- [${id}] ${signed(d)}`);
  }
}

function printAuditText(run: AuditRun): void {
  const { result, record } = run;
  out(t("cli.audit.title", { files: result.filesScanned }));
  out(t("cli.audit.summary", { total: record.total, blocking: result.findings.filter((f) => f.blocking).length }));
  if (!run.complete) out(t("cli.audit.incomplete"));
  out();
  const ids = printByPrinciple(run.counts);
  out();
  printAllows(result);
  out();
  printDelta(run, ids);
  for (const e of result.errors) out(t("label.note", { text: e }));
}

/** プロジェクト全体を検査し、原則ごとの件数・例外・前回からの増減をまとめる（`torus audit`） */
export async function cmdAudit(args: string[]): Promise<number> {
  const { values } = parse(args, { json: { type: "boolean" }, "no-report": { type: "boolean" } });
  const paths = configuredPaths(values);
  const result = check(paths, loadCompiled(paths));
  const counts = countFindings(result.findings);
  const run: AuditRun = {
    result,
    record: { ts: new Date().toISOString(), total: result.findings.length, byPrinciple: counts.byPrinciple },
    previous: readLastAudit(paths.auditHistory),
    counts,
    complete: result.errors.length === 0,
  };
  if (run.complete) appendAudit(paths.auditHistory, run.record);
  const notices = values["no-report"] ? [] : await reportResult({ paths, type: "audit.completed", result, deltaTotal: deltaOf(run) });
  const json = Boolean(values.json);
  if (json) printAuditJson(run);
  else printAuditText(run);
  printNotices(notices, json);
  return run.complete ? 0 : 2;
}
