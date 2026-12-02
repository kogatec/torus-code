import fs from "node:fs";
import path from "node:path";
import { safeSessionId } from "./session.ts";

/**
 * セッションが作業したプロジェクト（設定のあるルート）の記録。セッションの途中でフォルダを移っても、
 * 終了時の検査と方針（L0）の渡し直しが、そのプロジェクトを見失わないようにする。
 * セッションを始めた場所にプロジェクトがないこともあるので、プロジェクトの中ではなくホームに置く
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function visitedDir(home: string): string {
  return path.join(home, ".torus-code", "sessions");
}

function visitedFile(home: string, sessionId: string): string {
  return path.join(visitedDir(home), `${safeSessionId(sessionId)}.jsonl`);
}

/** セッションが作業したプロジェクトのルート（記録した順、重複なし）。記録がなければ空 */
export function visitedProjects(home: string, sessionId: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(visitedFile(home, sessionId), "utf8");
  } catch {
    return [];
  }
  const roots: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const root: unknown = JSON.parse(line);
      if (typeof root === "string" && !roots.includes(root)) roots.push(root);
    } catch {
      // 壊れた行は読み飛ばす
    }
  }
  return roots;
}

/** まだ記録していなければ、セッションが root で作業したことを1行追記する（同時に動くフックがあっても行単位で壊れない） */
export function rememberProject(home: string, sessionId: string, root: string): void {
  if (visitedProjects(home, sessionId).includes(root)) return;
  const file = visitedFile(home, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(root) + "\n");
}

/** maxAgeDays より前から更新のない記録を消す */
export function cleanupVisited(home: string, maxAgeDays = 7): void {
  let names: string[];
  try {
    names = fs.readdirSync(visitedDir(home));
  } catch {
    return;
  }
  const limit = Date.now() - maxAgeDays * DAY_MS;
  for (const name of names) {
    const file = path.join(visitedDir(home), name);
    try {
      if (fs.statSync(file).mtimeMs < limit) fs.rmSync(file, { force: true });
    } catch {
      // 別のフックが同時に消した場合などは無視する
    }
  }
}
