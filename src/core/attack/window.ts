import fs from "node:fs";
import path from "node:path";
import { currentHead } from "../git.ts";
import { writeFileAtomic, type ProjectPaths } from "../paths.ts";

/**
 * 前回の攻撃のあとの作業を数える窓。作業とは、重要領域のファイルを Edit・Write で変えた応答のこと
 * （終了時のフックは応答ごとに動くので、セッションの数ではなく、変更のあった応答を数える）。
 * 記録は .torus/cache の中に置く（利用者の手元だけのもの。コミットしない）
 */
export interface AttackWindow {
  /** 窓を始めたときの HEAD。新しいコードは、ここからの差分（コミットがなければ null） */
  base: string | null;
  /** 数えた作業の数 */
  count: number;
  /** セッションごとの、前に見たときの重要領域のファイルの変更行数の合計（増えていれば、その応答は新しい作業） */
  seen: [string, number][];
}

/** 窓の記録のファイル名（.torus/cache の中） */
const WINDOW_FILE = "attack-window.json";
/** 覚えておくセッションの数（古いものから忘れる） */
const MAX_SEEN = 50;

function windowFile(paths: ProjectPaths): string {
  return path.join(paths.cacheDir, WINDOW_FILE);
}

/** 読んだ窓の形を確かめる（キャッシュの中のファイルは壊れたり書き換えられたりしうる。形が違えば、ないものとして扱う） */
function isWindow(v: unknown): v is AttackWindow {
  if (typeof v !== "object" || v === null) return false;
  const fields = v as Record<string, unknown>;
  const isSeenEntry = (entry: unknown) => Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number";
  const shape = [
    typeof fields.base === "string" || fields.base === null,
    Number.isInteger(fields.count) && (fields.count as number) >= 0,
    Array.isArray(fields.seen) && fields.seen.every(isSeenEntry),
  ];
  return shape.every((ok) => ok);
}

/** 窓を読む。ないとき・形が違うときは null */
export function readWindow(paths: ProjectPaths): AttackWindow | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(windowFile(paths), "utf8"));
    return isWindow(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeWindow(paths: ProjectPaths, window: AttackWindow): void {
  writeFileAtomic(windowFile(paths), JSON.stringify(window));
}

/** 今の窓。なければ、今の HEAD から始める窓（まだ書かない） */
export function windowOrNew(paths: ProjectPaths): AttackWindow {
  return readWindow(paths) ?? { base: currentHead(paths.root), count: 0, seen: [] };
}

/**
 * このセッションの応答を数える。changed は、このセッションで重要領域のファイルに書いた行数の合計。
 * 前に見たときより増えていれば、新しい作業として数える。窓がなければ、start（セッションを始めたときの HEAD）から始める
 */
export function countWork(paths: ProjectPaths, session: string, changed: number, start: string | null): AttackWindow {
  const window = readWindow(paths) ?? { base: start, count: 0, seen: [] };
  const before = window.seen.find(([s]) => s === session)?.[1] ?? 0;
  if (changed <= before) return window;
  const seen = [...window.seen.filter(([s]) => s !== session), [session, changed] as [string, number]].slice(-MAX_SEEN);
  const next = { ...window, count: window.count + 1, seen };
  writeWindow(paths, next);
  return next;
}

/** 窓を今の HEAD から始め直す（攻撃役を頼んだとき・手で攻撃を始めたとき）。セッションごとの記録は残す */
export function restartWindow(paths: ProjectPaths): AttackWindow {
  const next = { ...windowOrNew(paths), base: currentHead(paths.root), count: 0 };
  writeWindow(paths, next);
  return next;
}

/** 新しいコードの材料を出すコマンド（基準がなければ、HEAD からの変更） */
export function materialCommand(window: Pick<AttackWindow, "base">): string {
  return window.base === null ? "torus attack --changed" : `torus attack --diff ${window.base}`;
}
