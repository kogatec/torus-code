import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureOwnDir, isRealDir, writeOwnFile, type ProjectPaths } from "./paths.ts";

/** 同じ違反でこの回数を超えて止めたら、以後は止めない（blockedCounts と比べる） */
export const MAX_BLOCKS = 3;

export interface FileState {
  file: string;
  /** このセッションで最初に触る前の指紋 */
  firstBaseline: string[];
  /** 直前の編集の前の指紋 */
  lastBaseline: string[];
  blockedCounts: Record<string, number>;
  changedLines: number;
  contextShown: boolean;
  /**
   * firstBaseline に指摘が入っていないパック（状態を作った編集後の検査で、そのパックを検査できなかった）。
   * 終了時の検査では、これらのパックの指摘を「この作業で入った」とみなさない。古い版の記録にはない
   */
  partialPacks?: string[];
}
export interface SessionMeta {
  reviewRequested: boolean;
  /** このセッションで、このプロジェクトの方針（L0）か、設定を読めないことの知らせを渡したか */
  policyShown: boolean;
  /** このセッションがこのプロジェクトに初めて触れたときの HEAD（コミットがなければ null。古い版の記録にはない） */
  baseHead?: string | null;
  /** Edit・Write を通さずに入った違反のうち、終了時に知らせたものの指紋（同じ違反で止めるのは1回だけ） */
  outsideNotified: string[];
  createdAt: string;
}

/** セッション ID をファイル名に使える形にする（記号は _ に置き換え、パスをたどれないようにする） */
export function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
}

function sessionDir(paths: ProjectPaths, sessionId: string): string {
  return path.join(paths.sessionsDir, safeSessionId(sessionId));
}

function stateFile(paths: ProjectPaths, sessionId: string, relFile: string): string {
  const key = crypto.createHash("sha1").update(relFile).digest("hex").slice(0, 16);
  return path.join(sessionDir(paths, sessionId), "files", `${key}.json`);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * 記録を書く。記録の場所（.torus/cache/sessions/…）にフォルダでないものや、ファイルの名前のフォルダがあれば、消してから書く
 * （持ち込まれた・壊れたキャッシュで書き込みが失敗すると、止める判断まで失われるため）
 */
function writeRecord(paths: ProjectPaths, file: string, content: string): void {
  ensureOwnDir(paths.torusDir, path.relative(paths.torusDir, path.dirname(file)).split(path.sep).join("/"));
  writeOwnFile(file, content);
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isCountMap = (v: unknown): v is Record<string, number> =>
  typeof v === "object" && v !== null && Object.values(v).every((n) => typeof n === "number");

/** 読んだ状態の形を確かめる（キャッシュの中のファイルは壊れたり書き換えられたりしうる。形が違えば、ないものとして扱う） */
function isFileState(v: unknown): v is FileState {
  if (typeof v !== "object" || v === null) return false;
  const fields = v as Record<string, unknown>;
  const shape = [
    typeof fields.file === "string",
    isStringArray(fields.firstBaseline),
    isStringArray(fields.lastBaseline),
    isCountMap(fields.blockedCounts),
    typeof fields.changedLines === "number",
    typeof fields.contextShown === "boolean",
    fields.partialPacks === undefined || isStringArray(fields.partialPacks),
  ];
  return shape.every((ok) => ok);
}

/** そのファイルの状態（なければ、形が違えば null） */
export function readFileState(paths: ProjectPaths, sessionId: string, relFile: string): FileState | null {
  const state = readJson(stateFile(paths, sessionId, relFile));
  return isFileState(state) ? state : null;
}

/** そのファイルの状態を書く */
export function writeFileState(paths: ProjectPaths, sessionId: string, state: FileState): void {
  writeRecord(paths, stateFile(paths, sessionId, state.file), JSON.stringify(state));
}

/** セッションの、形の合う状態をすべて返す（名前の順） */
export function listFileStates(paths: ProjectPaths, sessionId: string): FileState[] {
  const dir = path.join(sessionDir(paths, sessionId), "files");
  if (!isRealDir(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((name) => readJson(path.join(dir, name)))
    .filter(isFileState);
}

/** セッションの記録（レビューを頼んだか、方針を渡したか）。なければ既定値。形の違う値（壊れた記録）も既定値にする */
export function readMeta(paths: ProjectPaths, sessionId: string): SessionMeta {
  const raw = readJson(path.join(sessionDir(paths, sessionId), "meta.json"));
  const stored = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const flag = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  const createdAt = typeof stored.createdAt === "string" && !Number.isNaN(Date.parse(stored.createdAt)) ? stored.createdAt : new Date().toISOString();
  // 古い版が書いた meta には policyShown・baseHead がないので、既定値にする（baseHead は書かれていなければ持たない）
  const meta: SessionMeta = {
    reviewRequested: flag(stored.reviewRequested, false),
    policyShown: flag(stored.policyShown, false),
    outsideNotified: isStringArray(stored.outsideNotified) ? stored.outsideNotified : [],
    createdAt,
  };
  if (typeof stored.baseHead === "string" || stored.baseHead === null) meta.baseHead = stored.baseHead;
  return meta;
}

/** セッションの記録を書く */
export function writeMeta(paths: ProjectPaths, sessionId: string, meta: SessionMeta): void {
  writeRecord(paths, path.join(sessionDir(paths, sessionId), "meta.json"), JSON.stringify(meta));
}

/** セッションのフォルダの中で最後に更新された時刻 */
function lastTouched(dir: string): number {
  let latest = fs.statSync(dir).mtimeMs;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    latest = Math.max(latest, e.isDirectory() ? lastTouched(full) : fs.statSync(full).mtimeMs);
  }
  return latest;
}

/** maxAgeDays より前から更新のないセッションの記録を消す */
export function cleanupOldSessions(paths: ProjectPaths, maxAgeDays = 7): void {
  if (!isRealDir(paths.sessionsDir)) return;
  const limit = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  for (const e of fs.readdirSync(paths.sessionsDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dir = path.join(paths.sessionsDir, e.name);
    try {
      if (lastTouched(dir) < limit) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 別のフックが同時に消した場合などは無視する
    }
  }
}
