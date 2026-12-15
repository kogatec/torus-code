import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FINGERPRINT_VERSION } from "./fingerprint.ts";
import { writeFileAtomic, type ProjectPaths } from "./paths.ts";

/** 同じ違反でこの回数を超えて止めたら、以後は止めない（blockedCounts と比べる） */
export const MAX_BLOCKS = 3;

export interface FileState {
  file: string;
  /** 最初に触った時点でファイルがあったか（git でないとき、攻撃役の依頼が新規ファイルを見分けるのに使う。古い版の記録にはない） */
  existedAtStart?: boolean;
  /** このセッションで最初に触る前の指紋 */
  firstBaseline: string[];
  /** 直前の編集の前の指紋 */
  lastBaseline: string[];
  blockedCounts: Record<string, number>;
  changedLines: number;
  contextShown: boolean;
  /** 指紋の作り方の版（fingerprint.ts の FINGERPRINT_VERSION。古い版の記録にはない） */
  fingerprintVersion?: number;
}
export interface SessionMeta {
  reviewRequested: boolean;
  /** このセッションで、このプロジェクトの方針（L0）か、設定を読めないことの知らせを渡したか */
  policyShown: boolean;
  /** このセッションで攻撃役（torus-attacker）を頼んだか */
  attackRequested: boolean;
  /** 攻撃役の依頼・実証された攻撃での停止の回数（上限は ATTACK_LIMITS.maxRounds） */
  attackRounds: number;
  /** 攻撃の ID ごとに、実証された未修正の攻撃で止めた回数 */
  attackBlocked: Record<string, number>;
  /** このセッションがこのプロジェクトに初めて触れたときの HEAD（コミットがなければ null。古い版の記録にはない） */
  baseHead?: string | null;
  /** Edit・Write を通さずに入った違反のうち、終了時に知らせたものの指紋（同じ違反で止めるのは1回だけ） */
  outsideNotified: string[];
  /** このセッションで、編集の検査ができなかったことを本人に知らせたか（知らせるのは1回だけ。古い版の記録にはない） */
  checkFailureShown: boolean;
  /** このセッションで、終了時の検査ができなかったことを本人に知らせたか（知らせるのは1回だけ。古い版の記録にはない） */
  stopFailureShown: boolean;
  /** 編集の検査ができなかったファイル。書く前の基準を信じられないので、終了時に基準のコミットからの変更行で検査する */
  uncheckedFiles: string[];
  createdAt: string;
}

/** セッション ID をファイル名に使える形にする（記号は _ に置き換え、パスをたどれないようにする） */
export function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
}

function sessionDir(paths: ProjectPaths, sessionId: string): string {
  return path.join(paths.sessionsDir, safeSessionId(sessionId));
}

/** ファイルごとの状態の置き場所（ファイル名は、パスのハッシュ。古い版の記録は fingerprintVersion で読み分ける） */
function stateFile(paths: ProjectPaths, sessionId: string, relFile: string): string {
  const key = crypto.createHash("sha256").update(relFile).digest("hex").slice(0, 16);
  return path.join(sessionDir(paths, sessionId), "files", `${key}.json`);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** 今の指紋の作り方で書いた記録だけを使う（古い版の記録は、ないものとして扱う） */
function currentVersion(state: FileState | null): FileState | null {
  return state !== null && state.fingerprintVersion === FINGERPRINT_VERSION ? state : null;
}

/** このセッションでの、ファイルの状態（なければ・古い版の記録なら null） */
export function readFileState(paths: ProjectPaths, sessionId: string, relFile: string): FileState | null {
  return currentVersion(readJson<FileState>(stateFile(paths, sessionId, relFile)));
}

export function writeFileState(paths: ProjectPaths, sessionId: string, state: FileState): void {
  writeFileAtomic(stateFile(paths, sessionId, state.file), JSON.stringify(state));
}

/** このセッションのファイルの記録をすべて読む（読めないものは飛ばす。版は問わない） */
function readAllStates(paths: ProjectPaths, sessionId: string): FileState[] {
  const dir = path.join(sessionDir(paths, sessionId), "files");
  if (!fs.existsSync(dir)) return [];
  const states: FileState[] = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    const state = readJson<FileState>(path.join(dir, name));
    if (state) states.push(state);
  }
  return states;
}

/** このセッションのファイルの記録（今の指紋の作り方で書いたものだけ） */
export function listFileStates(paths: ProjectPaths, sessionId: string): FileState[] {
  return readAllStates(paths, sessionId).filter((s) => currentVersion(s) !== null);
}

/** 版の違う記録しかないかもしれないファイル（その記録の基準は使えないので、終了時に基準のコミットと比べる） */
export function staleStateFiles(paths: ProjectPaths, sessionId: string): string[] {
  const stale = readAllStates(paths, sessionId).filter((s) => currentVersion(s) === null && typeof s.file === "string");
  return [...new Set(stale.map((s) => s.file))].sort();
}

/** セッションの記録（レビューを頼んだか、方針を渡したか）。なければ既定値 */
export function readMeta(paths: ProjectPaths, sessionId: string): SessionMeta {
  const stored = readJson<Partial<SessionMeta>>(path.join(sessionDir(paths, sessionId), "meta.json"));
  // 古い版が書いた meta には policyShown がないので、既定値の上に重ねる
  const defaults: SessionMeta = {
    reviewRequested: false,
    policyShown: false,
    attackRequested: false,
    attackRounds: 0,
    attackBlocked: {},
    outsideNotified: [],
    checkFailureShown: false,
    stopFailureShown: false,
    uncheckedFiles: [],
    createdAt: new Date().toISOString(),
  };
  return { ...defaults, ...(stored ?? {}) };
}

export function writeMeta(paths: ProjectPaths, sessionId: string, meta: SessionMeta): void {
  writeFileAtomic(path.join(sessionDir(paths, sessionId), "meta.json"), JSON.stringify(meta));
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

export function cleanupOldSessions(paths: ProjectPaths, maxAgeDays = 7): void {
  if (!fs.existsSync(paths.sessionsDir)) return;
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
