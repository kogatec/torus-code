import fs from "node:fs";
import path from "node:path";
import { findProjectRoot, projectPaths } from "../core/paths.ts";
import { runHook } from "../hooks.ts";
import { initLangSafely } from "../core/i18n.ts";

/** Claude Code のフックの入口（hook） */

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** フックは何があっても利用者のセッションを壊さない。例外はログに残して 0 で終わる */
export async function cmdHook(args: string[]): Promise<number> {
  let event = "";
  try {
    event = args[0] ?? "";
    initLangSafely(() => {
      const projectRoot = findProjectRoot(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
      return projectRoot ? projectPaths(projectRoot).profile : undefined;
    });
    // 形は runHook の入口で確かめる。JSON として読めなければ空の入力にする
    let input: unknown = {};
    try {
      input = JSON.parse(await readStdin()) as unknown;
    } catch {
      input = {};
    }
    const result = runHook(event, input, process.env);
    if (result.stdout) process.stdout.write(result.stdout + "\n");
    return result.exitCode;
  } catch (err) {
    try {
      const root = findProjectRoot(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
      if (root) {
        const log = path.join(projectPaths(root).cacheDir, "hook-errors.log");
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.appendFileSync(log, `${new Date().toISOString()}\t${event}\t${(err as Error).stack ?? err}\n`);
      }
    } catch {
      // ログも書けないときは黙って終わる
    }
    return 0;
  }
}
