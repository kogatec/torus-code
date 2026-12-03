// torus-event.v1.schema.json に合わせた手書きの検証（外部入力は入口でここを通す）。

export interface TorusAllow {
  principle: string;
  rule_id: string;
  file: string;
  line: number;
  reason: string | null;
}
export interface TorusEvent {
  schema: "torus.event.v1";
  event_id: string;
  type: "audit.completed" | "check.completed";
  occurred_at: string;
  project: { id: string; name: string; repo: string | null; branch: string | null; commit: string | null };
  tool: { name: "torus-code"; version: string };
  summary: {
    total: number;
    blocking: number;
    by_principle: Record<string, number>;
    waived: number;
    invalid_allows: number;
    delta_total: number | null;
  };
  allows: TorusAllow[];
}
export type EventValidation = { ok: true; event: TorusEvent } | { ok: false; errors: string[] };

const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40,64}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PRINCIPLE = /^[A-Z0-9-]{3,40}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
export const MAX_ALLOWS = 1000;
/** DB の integer の上限（約束の schema の maximum と同じ） */
export const INT_MAX = 2147483647;
const INT_MIN = -2147483648;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isInt(v: unknown, min: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= INT_MAX;
}
function strOrNull(v: unknown, max: number): boolean {
  return v === null || (typeof v === "string" && v.length <= max);
}
function noExtra(o: Obj, allowed: string[], path: string, errors: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errors.push(`${path}.${k}: 未知のプロパティ`);
}
function need(o: Obj, keys: string[], path: string, errors: string[]): void {
  for (const k of keys) if (!(k in o)) errors.push(`${path}.${k}: 必須です`);
}

function checkProject(p: unknown, errors: string[]): void {
  if (!isObj(p)) return void errors.push("project: オブジェクトが必要です");
  need(p, ["id", "name", "repo", "branch", "commit"], "project", errors);
  noExtra(p, ["id", "name", "repo", "branch", "commit"], "project", errors);
  if (typeof p.id !== "string" || !SHA256.test(p.id)) errors.push("project.id: sha256 の hex 64 桁が必要です");
  if (typeof p.name !== "string" || p.name.length < 1 || p.name.length > 200) errors.push("project.name: 1〜200 文字");
  if (p.repo !== null && !(typeof p.repo === "string" && REPO.test(p.repo))) errors.push("project.repo: owner/name か null");
  if (!strOrNull(p.branch, 255)) errors.push("project.branch: 255 文字以下か null");
  if (p.commit !== null && !(typeof p.commit === "string" && COMMIT.test(p.commit))) errors.push("project.commit: 40〜64 桁の hex か null");
}

function checkSummary(s: unknown, errors: string[]): void {
  if (!isObj(s)) return void errors.push("summary: オブジェクトが必要です");
  const keys = ["total", "blocking", "by_principle", "waived", "invalid_allows", "delta_total"];
  need(s, keys, "summary", errors);
  noExtra(s, keys, "summary", errors);
  for (const k of ["total", "blocking", "waived", "invalid_allows"]) {
    if (!isInt(s[k], 0)) errors.push(`summary.${k}: 0 以上の整数`);
  }
  if (s.delta_total !== null && !isInt(s.delta_total, INT_MIN)) errors.push("summary.delta_total: 整数か null");
  if (!isObj(s.by_principle)) return void errors.push("summary.by_principle: オブジェクトが必要です");
  for (const [k, v] of Object.entries(s.by_principle)) {
    if (!PRINCIPLE.test(k)) errors.push(`summary.by_principle.${k}: 原則 ID の形ではありません`);
    if (!isInt(v, 0)) errors.push(`summary.by_principle.${k}: 0 以上の整数`);
  }
}

function checkAllow(a: unknown, i: number, errors: string[]): void {
  const path = `allows[${i}]`;
  if (!isObj(a)) return void errors.push(`${path}: オブジェクトが必要です`);
  const keys = ["principle", "rule_id", "file", "line", "reason"];
  need(a, keys, path, errors);
  noExtra(a, keys, path, errors);
  if (typeof a.principle !== "string" || !PRINCIPLE.test(a.principle)) errors.push(`${path}.principle: 原則 ID の形ではありません`);
  if (typeof a.rule_id !== "string" || a.rule_id.length > 200) errors.push(`${path}.rule_id: 200 文字以下の文字列`);
  if (typeof a.file !== "string" || a.file.length > 1000) errors.push(`${path}.file: 1000 文字以下の文字列`);
  if (!isInt(a.line, 1)) errors.push(`${path}.line: 1 以上の整数`);
  if (!strOrNull(a.reason, 2000)) errors.push(`${path}.reason: 2000 文字以下か null`);
}

function checkTop(o: Obj, errors: string[]): void {
  const keys = ["schema", "event_id", "type", "occurred_at", "project", "tool", "summary", "allows"];
  need(o, keys, "$", errors);
  noExtra(o, keys, "$", errors);
  if (o.schema !== "torus.event.v1") errors.push("schema: torus.event.v1 が必要です");
  if (typeof o.event_id !== "string" || !UUID4.test(o.event_id)) errors.push("event_id: UUID v4 が必要です");
  if (o.type !== "audit.completed" && o.type !== "check.completed") errors.push("type: audit.completed か check.completed");
  if (typeof o.occurred_at !== "string" || !DATE_TIME.test(o.occurred_at) || Number.isNaN(Date.parse(o.occurred_at))) {
    errors.push("occurred_at: RFC 3339 の日時が必要です");
  }
  if (isObj(o.tool)) {
    noExtra(o.tool, ["name", "version"], "tool", errors);
    if (o.tool.name !== "torus-code") errors.push("tool.name: torus-code が必要です");
    if (typeof o.tool.version !== "string" || o.tool.version.length > 50) errors.push("tool.version: 50 文字以下の文字列");
  } else {
    errors.push("tool: オブジェクトが必要です");
  }
}

/** 約束のスキーマに照らして検証する。通れば型の付いた値を返す */
export function validateEvent(input: unknown): EventValidation {
  const errors: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ["$: オブジェクトが必要です"] };
  checkTop(input, errors);
  checkProject(input.project, errors);
  checkSummary(input.summary, errors);
  if (!Array.isArray(input.allows)) {
    errors.push("allows: 配列が必要です");
  } else if (input.allows.length > MAX_ALLOWS) {
    errors.push(`allows: ${MAX_ALLOWS} 件以下`);
  } else {
    input.allows.forEach((a, i) => checkAllow(a, i, errors));
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, event: input as unknown as TorusEvent };
}
