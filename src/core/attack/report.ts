import { t } from "../i18n.ts";
import { ATTACK_LIMITS } from "./limits.ts";
import type { AttackEntry, InconclusiveReason, RunOutcome } from "./types.ts";

/** 1件の実行結果（実行後の登録簿の状態つき） */
export interface RunItem {
  entry: AttackEntry;
  outcome: RunOutcome;
  reason: InconclusiveReason | null;
  ms: number;
}

/** 判定できなかったか（今回の実行が判定不能、または状態が inconclusive） */
function isInconclusive(i: RunItem): boolean {
  return i.outcome === "inconclusive" || i.entry.status === "inconclusive";
}

export type OverallOutcome = "demonstrated" | "inconclusive" | "clean";

/** 全体の結果 */
export function overallOutcome(items: RunItem[]): OverallOutcome {
  if (items.some((i) => i.entry.status === "demonstrated")) return "demonstrated";
  if (items.some(isInconclusive)) return "inconclusive";
  return "clean";
}

/** 終了コード：実証された攻撃があれば 1、なければ判定できないものがあれば 4、すべて防御なら 0 */
export function exitCodeOf(overall: OverallOutcome): number {
  if (overall === "demonstrated") return 1;
  return overall === "inconclusive" ? 4 : 0;
}

const jsonItem = (i: RunItem) => ({ id: i.entry.id, status: i.entry.status, outcome: i.outcome, reason: i.reason, ms: i.ms });

/** --json の出力（1つの JSON 文書） */
export function renderRunJson(items: RunItem[]): string {
  return JSON.stringify({ outcome: overallOutcome(items), results: items.map(jsonItem) }, null, 2);
}

function describe(entry: AttackEntry): string {
  const regressed = entry.regressed && entry.status === "demonstrated" ? ` ${t("attack.report.regressed")}` : "";
  return t("attack.report.item", { id: entry.id, category: entry.category, title: entry.title, target: entry.targets.join(t("list.sep")) }) + regressed;
}

/** 実証された攻撃の節：筋書き、再現テストのパス、修正方針 */
/** 今回の再実行が判定できなかったのに、実証済みのままにしているときの説明 */
function stillDemonstrated(e: AttackEntry): string[] {
  const last = e.lastRun;
  if (!last || last.outcome !== "inconclusive" || !last.reason) return [];
  return [`  ${t("attack.report.stillDemonstrated", { reason: last.reason, text: t(`attack.reason.${last.reason}`) })}`];
}

function demonstratedSections(list: AttackEntry[]): string[] {
  if (list.length === 0) return [];
  return [
    "",
    t("attack.report.demonstrated"),
    ...list.flatMap((e) => [`- ${describe(e)}`, `  ${t("attack.report.scenario", { scenario: e.scenario })}`, ...stillDemonstrated(e)]),
    "",
    t("attack.report.testPath"),
    ...list.flatMap((e) => [`- ${e.testFile}`, `  ${t("attack.report.repro", { command: `node --test ${e.testFile}` })}`]),
    "",
    t("attack.report.fix"),
    ...list.map((e) => `- ${t("attack.report.fixItem", { id: e.id, fix: e.fix })}`),
  ];
}

function inconclusiveSection(items: RunItem[]): string[] {
  if (items.length === 0) return [];
  return [
    "",
    t("attack.report.inconclusive"),
    ...items.map((i) => {
      const reason = i.reason ?? i.entry.lastRun?.reason ?? "no-tests";
      return `- ${t("attack.report.inconclusiveItem", { id: i.entry.id, title: i.entry.title, reason, text: t(`attack.reason.${reason}`) })}`;
    }),
  ];
}

/** `torus attack run` のレポート（設計 §10。該当のない節は出さない） */
export function renderRunReport(items: RunItem[]): string {
  const lines: string[] = [t("attack.report.title", { count: items.length })];
  const demonstrated = items.filter((i) => i.entry.status === "demonstrated").map((i) => i.entry);
  const fixed = items.filter((i) => i.entry.status === "fixed" && !isInconclusive(i));
  const inconclusive = items.filter((i) => isInconclusive(i) && i.entry.status !== "demonstrated");
  lines.push(...demonstratedSections(demonstrated));
  if (fixed.length) lines.push("", t("attack.report.fixed"), ...fixed.map((i) => `- ${describe(i.entry)}`));
  lines.push(...inconclusiveSection(inconclusive));
  if (demonstrated.length + fixed.length + inconclusive.length === 0) lines.push("", t("attack.report.clean"));
  if (demonstrated.length > 0) {
    lines.push("", t("label.note", { text: t("attack.report.nextRun", { count: demonstrated.length }) }));
    const stuck = demonstrated.filter((e) => e.rounds >= ATTACK_LIMITS.maxFixRounds);
    if (stuck.length > 0) lines.push(t("label.note", { text: t("attack.report.needsHuman", { ids: stuck.map((e) => e.id).join(t("list.sep")) }) }));
  }
  lines.push(t("label.note", { text: t("attack.report.limits") }));
  return lines.join("\n");
}

/** `torus attack status` の一覧 */
export function renderStatus(attacks: AttackEntry[]): string {
  if (attacks.length === 0) return t("cli.attack.status.empty");
  return attacks
    .map((a) => t("cli.attack.status.line", { id: a.id, status: a.status, category: a.category, title: a.title, targets: a.targets.join(t("list.sep")) }))
    .join("\n");
}
