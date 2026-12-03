// 構造化ログとリクエスト ID。秘密（鍵・Authorization・本文）は出さない。エラーは名前・メッセージ・cause の名前とメッセージだけ。
import { randomUUID } from "node:crypto";

export interface LogEntry {
  level: "info" | "warn" | "error";
  msg: string;
  request_id: string;
  [key: string]: unknown;
}
export interface RequestContext {
  requestId: string;
  log: (entry: LogEntry) => void;
}

function stderrLog(entry: LogEntry): void {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}

/** リクエストごとの文脈。応答の request_id とログの request_id が同じになる */
export function newContext(log: (entry: LogEntry) => void = stderrLog): RequestContext {
  return { requestId: randomUUID(), log };
}

/** エラーを、ログに出してよい形（名前・メッセージ・cause）にする */
export function describeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { name: "NonError" };
  const out: Record<string, unknown> = { name: err.name, message: err.message };
  if (err.cause instanceof Error) out.cause = { name: err.cause.name, message: err.cause.message };
  return out;
}
