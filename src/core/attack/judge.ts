import type { InconclusiveReason, RunOutcome } from "./types.ts";

export type ReportKind = "tap" | "junit";

export interface TestResult {
  name: string;
  passed: boolean;
  /** assert の失敗（ERR_ASSERTION / AssertionError）。構文エラーや TypeError は偽 */
  assertionFailure: boolean;
  /** SKIP・TODO（node）、skipped・xfail（pytest）が付いていた。成功とも失敗とも数えない */
  skipped?: boolean;
}

export interface ParsedRun {
  results: TestResult[];
  /** ファイルを読み込めなかった（構文エラー・import の失敗など） */
  loadError: boolean;
  /** TAP の計画行（1..N）の N。なければ null（junit では使わない） */
  planned: number | null;
  /** TAP の最上位の結果行の数（計画と照らす） */
  topLevel: number;
}

const TEST_LINE = /^(\s*)(not ok|ok) \d+ - (.*)$/;
const DIRECTIVE = /\s+#\s*(SKIP|TODO)\b.*$/i;

function attrOf(attrs: string, name: string): string {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return (m?.[1] ?? "").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** その結果行の診断（2字下げの YAML）に code: 'ERR_ASSERTION' があるか。深く字下げされた行（エラーの本文）は数えない */
function hasAssertionCode(lines: string[], from: number, indent: number): boolean {
  const codeLine = new RegExp(`^ {${indent + 2}}code: '?([A-Za-z_]+)'?\\s*$`);
  for (let j = from; j < lines.length && !TEST_LINE.test(lines[j]) && !lines[j].startsWith("#"); j++) {
    if (codeLine.exec(lines[j])?.[1] === "ERR_ASSERTION") return true;
  }
  return false;
}

/**
 * node の TAP：テストごとに「ok / not ok」の行と、その後ろの診断が続く。
 * assert の失敗は診断に code: 'ERR_ASSERTION'、それ以外の例外は ERR_TEST_FAILURE など（Node v26 で確認）。
 * 読み込みの失敗は、テストが1つも出ないか、ファイル名の「not ok」が1つ出る。末尾の計画行（1..N）は結果の件数と照らす
 */
function parseTap(text: string, fileName: string): ParsedRun {
  const lines = text.split("\n");
  const results: TestResult[] = [];
  let loadError = false;
  let topLevel = 0;
  let planned: number | null = null;
  lines.forEach((line, i) => {
    const plan = /^1\.\.(\d+)\s*$/.exec(line);
    if (plan) planned = Number(plan[1]);
    const m = TEST_LINE.exec(line);
    if (!m) return;
    if (m[1].length === 0) topLevel += 1;
    const name = m[3].replace(DIRECTIVE, "").trim();
    const passed = m[2] === "ok";
    if (name === fileName) {
      loadError = loadError || !passed;
      return;
    }
    const skipped = DIRECTIVE.test(m[3]);
    const assertion = !passed && !skipped && hasAssertionCode(lines, i + 1, m[1].length);
    results.push({ name, passed: passed && !skipped, assertionFailure: assertion, ...(skipped ? { skipped: true } : {}) });
  });
  return { results, loadError, planned, topLevel };
}

/** pytest の --junitxml：failure の message は "assert ..." か "AssertionError: ..."、それ以外（error 要素など）は assert ではない */
function parseJunit(text: string): ParsedRun {
  const results: TestResult[] = [];
  let loadError = false;
  for (const m of text.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const name = attrOf(m[1], "name");
    const body = m[2] ?? "";
    if (/<skipped\b/.test(body)) {
      results.push({ name, passed: false, assertionFailure: false, skipped: true });
      continue;
    }
    const failure = /<failure\b([^>]*)>/.exec(body);
    const errored = /<error\b/.test(body);
    const assertion = failure !== null && (/AssertionError/.test(attrOf(failure[1], "type")) || /^(assert\b|AssertionError)/.test(attrOf(failure[1], "message")));
    if (errored && !/baseline|attack/i.test(name)) loadError = true;
    else results.push({ name, passed: failure === null && !errored, assertionFailure: assertion });
  }
  return { results, loadError, planned: null, topLevel: 0 };
}

/** 実行結果のレポート（node は TAP、pytest は junit）を、テストごとの結果にする */
export function parseResults(kind: ReportKind, text: string, fileName = ""): ParsedRun {
  return kind === "tap" ? parseTap(text, fileName) : parseJunit(text);
}

function isBaseline(r: TestResult, kind: ReportKind): boolean {
  return kind === "tap" ? /^baseline\s*:/i.test(r.name) : /baseline/i.test(r.name);
}
function isAttack(r: TestResult, kind: ReportKind): boolean {
  return kind === "tap" ? /^attack\s*:/i.test(r.name) : /attack/i.test(r.name);
}

/**
 * 判定（設計 §8.2）：baseline が全部通り、attack に assert の失敗があれば exploited。壊れたテストは穴の実証にならない。
 * 方針は「判定できないときは通さない」：失敗がないのに終了コードが 0 でない、計画と件数が合わない、attack が飛ばされた、は defended にしない
 */
export function classify(parsed: ParsedRun, kind: ReportKind, exitCode: number | null): { outcome: RunOutcome; reason: InconclusiveReason | null } {
  const { results, loadError } = parsed;
  const inconclusive = (reason: InconclusiveReason) => ({ outcome: "inconclusive" as const, reason });
  const baseline = results.filter((r) => isBaseline(r, kind));
  const attacks = results.filter((r) => isAttack(r, kind) && !isBaseline(r, kind));
  if (loadError || (results.length === 0 && exitCode !== 0)) return inconclusive("load-error");
  if (kind === "tap" && (parsed.planned === null || parsed.planned !== parsed.topLevel)) return inconclusive("incomplete-report");
  if (baseline.length === 0 || attacks.length === 0) return inconclusive("no-tests");
  if (attacks.some((r) => r.skipped)) return inconclusive("skipped-attack");
  if (baseline.some((r) => !r.passed)) return inconclusive("baseline-failed");
  if (attacks.some((r) => !r.passed && r.assertionFailure)) return { outcome: "exploited", reason: null };
  if (attacks.some((r) => !r.passed)) return inconclusive("non-assertion");
  if (exitCode !== 0) return inconclusive("abnormal-exit");
  return { outcome: "defended", reason: null };
}
