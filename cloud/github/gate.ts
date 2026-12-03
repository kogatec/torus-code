// PR のマージを止める判定。`torus check --json` の出力を読み、失敗か成功かを決める。
// 使い方: node gate-main.ts <check.json> [--fail-on blocking|any|none]（入口は gate-main.ts。ここは読み込んでも何も実行しない）
import fs from "node:fs";

export type FailOn = "blocking" | "any" | "none";

export interface GateFinding {
  ruleId: string;
  principle: string;
  severity: string;
  blocking: boolean;
  file: string;
  line: number;
  message: string;
}
export interface GateWaiver {
  finding: GateFinding;
  reason: string;
}
export interface CheckJson {
  findings: GateFinding[];
  waived: GateWaiver[];
  invalidAllows: GateFinding[];
  errors: string[];
  notes: string[];
}
export interface GateResult {
  ok: boolean;
  reasons: string[];
  annotations: string[];
  summary: string;
}


export type Lang = "ja" | "en";

/** 言語の決め方は CLI と同じ: TORUS_LANG（ja|en）→ LC_ALL → LC_MESSAGES → LANG（ja で始まれば ja、他の空でない値は en）→ 既定 en */
export function resolveLang(env: NodeJS.ProcessEnv): Lang {
  const explicit = env.TORUS_LANG;
  if (explicit === "ja" || explicit === "en") return explicit;
  for (const name of ["LC_ALL", "LC_MESSAGES", "LANG"]) {
    const value = env[name];
    if (value) return value.toLowerCase().startsWith("ja") ? "ja" : "en";
  }
  return "en";
}

interface Messages {
  usage: string;
  badFailOn: (v: string) => string;
  notJson: string;
  notObject: string;
  badFinding: string;
  badWaived: string;
  notArray: (name: string) => string;
  errorsLeft: (n: number) => string;
  invalidAllows: (n: number) => string;
  blockingFindings: (n: number) => string;
  annotationTitle: string;
  checkError: string;
  invalidAllowTitle: string;
  passed: string;
  failed: string;
  counts: (all: number, blocking: number, waived: number, invalid: number) => string;
  tableHeader: [string, string, string, string];
  yes: string;
  no: string;
  invalidAllowsHeading: string;
  waivedHeading: string;
  waivedTitle: string;
  waivedHeader: [string, string, string];
  checkErrorLine: (e: string) => string;
  noteLine: (n: string) => string;
  cannotRead: (detail: string) => string;
}

const MESSAGES: Record<Lang, Messages> = {
  en: {
    usage: "Usage: gate.ts <check.json> [--fail-on blocking|any|none]",
    badFailOn: (v) => `fail-on must be one of blocking / any / none: ${v}`,
    notJson: "The output of torus check is not valid JSON",
    notObject: "The output of torus check is not an object",
    badFinding: "A finding has an invalid shape",
    badWaived: "A waived entry has an invalid shape",
    notArray: (name) => `${name} is not an array`,
    errorsLeft: (n) => `The check could not run to completion (${n} error(s)); it is not confirmed that there are no violations`,
    invalidAllows: (n) => `${n} torus-allow comment(s) have no reason`,
    blockingFindings: (n) => `${n} finding(s) block the merge`,
    annotationTitle: "Torus Code check error",
    checkError: "Torus Code check error",
    invalidAllowTitle: "torus-allow without a reason",
    passed: "passed",
    failed: "failed",
    counts: (all, blocking, waived, invalid) =>
      `Findings: ${all} (blocking: ${blocking}) / waived with a reason: ${waived} / torus-allow without a reason: ${invalid}`,
    tableHeader: ["Blocking", "Principle", "Location", "Message"],
    yes: "yes",
    no: "no",
    invalidAllowsHeading: "`torus-allow` without a reason (the check will not pass until a reason is written):",
    waivedHeading: "Waived with `torus-allow` (reason given):",
    waivedTitle: "torus-allow (waived)",
    waivedHeader: ["Principle", "Location", "Reason"],
    checkErrorLine: (e) => `Check error: ${e}`,
    noteLine: (n) => `Note: ${n}`,
    cannotRead: (detail) => `Cannot read the check result: ${detail}`,
  },
  ja: {
    usage: "使い方: gate.ts <check.json> [--fail-on blocking|any|none]",
    badFailOn: (v) => `fail-on は blocking / any / none のどれかです: ${v}`,
    notJson: "torus check の出力が JSON として読めません",
    notObject: "torus check の出力がオブジェクトではありません",
    badFinding: "指摘の形が不正です",
    badWaived: "waived の形が不正です",
    notArray: (name) => `${name} が配列ではありません`,
    errorsLeft: (n) => `検査を最後まで実行できませんでした（${n} 件）。違反がないことは確かめられていません`,
    invalidAllows: (n) => `理由のない torus-allow が ${n} 件あります`,
    blockingFindings: (n) => `マージを止める指摘が ${n} 件あります`,
    annotationTitle: "Torus Code 検査エラー",
    checkError: "Torus Code 検査エラー",
    invalidAllowTitle: "理由のない torus-allow",
    passed: "通過",
    failed: "失敗",
    counts: (all, blocking, waived, invalid) =>
      `指摘 ${all}（必須 ${blocking}）／ 例外（理由つき）${waived} ／ 理由のない例外 ${invalid}`,
    tableHeader: ["必須", "原則", "場所", "内容"],
    yes: "はい",
    no: "いいえ",
    invalidAllowsHeading: "理由のない `torus-allow`（理由を書くまで通りません）:",
    waivedHeading: "`torus-allow` で外した指摘（理由つき）:",
    waivedTitle: "torus-allow（理由つき）",
    waivedHeader: ["原則", "場所", "理由"],
    checkErrorLine: (e) => `検査エラー: ${e}`,
    noteLine: (n) => `注記: ${n}`,
    cannotRead: (detail) => `検査の結果を読めません: ${detail}`,
  },
};

export class GateInputError extends Error {
  readonly code = "GATE_INPUT";
}

/** `::error ...::メッセージ` のメッセージ部分のエスケープ */
export function escapeData(s: string): string {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
/** `file=` `title=` など属性値のエスケープ（`:` と `,` も） */
export function escapeProperty(s: string): string {
  return escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asFinding(v: unknown, m: Messages): GateFinding {
  if (!isRecord(v)) throw new GateInputError(m.badFinding);
  const { ruleId, principle, severity, blocking, file, line, message } = v;
  const stringsOk = [ruleId, principle, severity, file, message].every((x) => typeof x === "string");
  const lineOk = typeof line === "number" && Number.isInteger(line) && line >= 1;
  if (!stringsOk || typeof blocking !== "boolean" || !lineOk) throw new GateInputError(m.badFinding);
  return {
    ruleId: ruleId as string,
    principle: principle as string,
    severity: severity as string,
    blocking,
    file: file as string,
    line,
    message: message as string,
  };
}

function asArray(v: unknown, name: string, m: Messages): unknown[] {
  if (!Array.isArray(v)) throw new GateInputError(m.notArray(name));
  return v;
}

/** 出力の JSON を読む。壊れていれば GateInputError（検査できていないので、呼び出し側は失敗にする） */
export function parseCheckJson(text: string, lang: Lang = "en"): CheckJson {
  const m = MESSAGES[lang];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new GateInputError(m.notJson);
  }
  if (!isRecord(raw)) throw new GateInputError(m.notObject);
  return {
    findings: asArray(raw.findings, "findings", m).map((f) => asFinding(f, m)),
    waived: asArray(raw.waived, "waived", m).map((w) => {
      if (!isRecord(w)) throw new GateInputError(m.badWaived);
      return { finding: asFinding(w.finding, m), reason: String(w.reason ?? "") };
    }),
    invalidAllows: asArray(raw.invalidAllows, "invalidAllows", m).map((f) => asFinding(f, m)),
    errors: asArray(raw.errors, "errors", m).map(String),
    notes: Array.isArray(raw.notes) ? raw.notes.map(String) : [],
  };
}

function annotate(level: "error" | "warning", f: GateFinding, title: string): string {
  const props = `file=${escapeProperty(f.file)},line=${f.line},title=${escapeProperty(title)}`;
  return `::${level} ${props}::${escapeData(f.message)}`;
}

function mdCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function renderSummary(r: CheckJson, ok: boolean, reasons: string[], m: Messages): string {
  const lines = [`## Torus Code ${ok ? "✅" : "❌"} ${ok ? m.passed : m.failed}`, ""];
  for (const reason of reasons) lines.push(`- ${mdCell(reason)}`);
  if (reasons.length > 0) lines.push("");
  const blocking = r.findings.filter((f) => f.blocking).length;
  lines.push(m.counts(r.findings.length, blocking, r.waived.length, r.invalidAllows.length), "");
  if (r.findings.length > 0) {
    const [h1, h2, h3, h4] = m.tableHeader;
    lines.push(`| ${h1} | ${h2} | ${h3} | ${h4} |`, "|---|---|---|---|");
    for (const f of r.findings) {
      const cells = [f.blocking ? m.yes : m.no, f.principle, mdCell(`${f.file}:${f.line}`), mdCell(f.message)];
      lines.push(`| ${cells.join(" | ")} |`);
    }
    lines.push("");
  }
  if (r.invalidAllows.length > 0) {
    lines.push(m.invalidAllowsHeading, "");
    for (const f of r.invalidAllows) lines.push(`- ${mdCell(`${f.file}:${f.line}`)} ${mdCell(f.principle)}`);
    lines.push("");
  }
  if (r.waived.length > 0) {
    const [w1, w2, w3] = m.waivedHeader;
    lines.push(m.waivedHeading, "", `| ${w1} | ${w2} | ${w3} |`, "|---|---|---|");
    for (const w of r.waived) lines.push(`| ${mdCell(w.finding.principle)} | ${mdCell(`${w.finding.file}:${w.finding.line}`)} | ${mdCell(w.reason)} |`);
    lines.push("");
  }
  for (const e of r.errors) lines.push(m.checkErrorLine(mdCell(e)), "");
  for (const n of r.notes) lines.push(m.noteLine(mdCell(n)), "");
  return lines.join("\n");
}

function selectFailing(findings: GateFinding[], failOn: FailOn): GateFinding[] {
  if (failOn === "any") return findings;
  if (failOn === "none") return [];
  return findings.filter((f) => f.blocking);
}

/** 判定の本体。純粋な関数（入出力なし） */
export function evaluate(r: CheckJson, failOn: FailOn = "blocking", lang: Lang = "en"): GateResult {
  const m = MESSAGES[lang];
  const reasons: string[] = [];
  const annotations: string[] = [];

  if (r.errors.length > 0) reasons.push(m.errorsLeft(r.errors.length));
  if (r.invalidAllows.length > 0) reasons.push(m.invalidAllows(r.invalidAllows.length));
  const failingFindings = selectFailing(r.findings, failOn);
  if (failingFindings.length > 0) reasons.push(m.blockingFindings(failingFindings.length));

  for (const e of r.errors) annotations.push(`::error title=${escapeProperty(m.annotationTitle)}::${escapeData(e)}`);
  for (const f of r.findings) {
    const fails = failingFindings.includes(f);
    annotations.push(annotate(fails ? "error" : "warning", f, `${f.principle} ${f.ruleId}`));
  }
  for (const f of r.invalidAllows) {
    annotations.push(annotate("error", f, `${f.principle} ${m.invalidAllowTitle}`));
  }

  for (const w of r.waived) {
    annotations.push(annotate("warning", { ...w.finding, message: w.reason }, `${w.finding.principle} ${m.waivedTitle}`));
  }

  const ok = reasons.length === 0;
  return { ok, reasons, annotations, summary: renderSummary(r, ok, reasons, m) };
}

function parseFailOn(v: string | undefined, m: Messages): FailOn {
  if (v === undefined || v === "") return "blocking";
  if (v === "blocking" || v === "any" || v === "none") return v;
  throw new GateInputError(m.badFailOn(v));
}

/** 引数を読み、判定して、注釈と要約を出す。終了コード（0 通過・1 失敗）を返す */
export function run(argv: string[], env: NodeJS.ProcessEnv, out: (s: string) => void): number {
  const lang = resolveLang(env);
  const m = MESSAGES[lang];
  const file = argv[0];
  if (!file) throw new GateInputError(m.usage);
  const flag = argv.indexOf("--fail-on");
  const failOn = parseFailOn(flag >= 0 ? argv[flag + 1] : undefined, m);
  let result: GateResult;
  try {
    result = evaluate(parseCheckJson(fs.readFileSync(file, "utf8"), lang), failOn, lang);
  } catch (err) {
    if (!isReadable(err)) throw err;
    const message = m.cannotRead(err.message);
    out(`::error title=${escapeProperty("Torus Code")}::${escapeData(message)}`);
    appendSummary(env, `## Torus Code ❌ ${m.failed}\n\n${message}\n`);
    return 1;
  }
  for (const a of result.annotations) out(a);
  appendSummary(env, result.summary);
  return result.ok ? 0 : 1;
}

function isReadable(err: unknown): err is Error {
  if (err instanceof GateInputError) return true;
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

function appendSummary(env: NodeJS.ProcessEnv, markdown: string): void {
  const target = env.GITHUB_STEP_SUMMARY;
  if (target) fs.appendFileSync(target, `${markdown}\n`);
}
