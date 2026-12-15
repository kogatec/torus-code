import path from "node:path";
import { findProjectRoot, projectPaths } from "./core/paths.ts";
import { runMcpServer } from "./mcp.ts";
import { dictionaryProblems, initLangSafely, t } from "./core/i18n.ts";
import { usage, out } from "./cli/common.ts";
import { cmdInit, cmdStyles, cmdStyle } from "./cli/style.ts";
import { cmdStatus, cmdPrinciples, cmdExplain, cmdCloud, cmdUpdate, cmdLock, cmdExport } from "./cli/project.ts";
import { cmdCheck } from "./cli/check.ts";
import { cmdAudit } from "./cli/audit.ts";
import { cmdReviewContext } from "./cli/review.ts";
import { cmdAttack } from "./cli/attack.ts";
import { cmdHook } from "./cli/hook.ts";

// head などに繋いで途中で閉じられても、エラーを出さずに終わる
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

/** 引数の --project / --torus-dir から、言語を決めるために読む profile.yaml の場所を探す（なければ undefined） */
function profileFileFromArgs(argv: string[]): string | undefined {
  const valueOf = (name: string): string | undefined => {
    const i = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (i < 0) return undefined;
    return argv[i].includes("=") ? argv[i].slice(name.length + 1) : argv[i + 1];
  };
  const start = path.resolve(valueOf("--project") ?? process.cwd());
  const torusDir = valueOf("--torus-dir");
  if (torusDir) return projectPaths(start, path.resolve(torusDir)).profile;
  const root = findProjectRoot(start);
  return root ? projectPaths(root).profile : undefined;
}

/** コマンドの名前と処理（mcp は終わらずに動き続けるので、main で別に扱う） */
const COMMANDS: Record<string, (args: string[]) => number | Promise<number>> = {
  init: cmdInit,
  styles: cmdStyles,
  style: cmdStyle,
  cloud: cmdCloud,
  status: cmdStatus,
  principles: cmdPrinciples,
  explain: cmdExplain,
  check: cmdCheck,
  audit: cmdAudit,
  update: cmdUpdate,
  lock: cmdLock,
  export: cmdExport,
  "review-context": cmdReviewContext,
  attack: cmdAttack,
  hook: cmdHook,
};

const HELP_COMMANDS = new Set(["help", "--help", "-h"]);

/** メッセージの辞書を読めないときの扱い。続けてよければ null、ここで終えるなら終了コードを返す */
function dictionaryStop(command: string | undefined): number | null {
  const problems = dictionaryProblems();
  if (problems.length === 0) return null;
  const detail = problems.map((p) => p.message).join(" ; ");
  if (command === "hook" || command === "mcp") {
    // フックと MCP は失敗させない。一覧の ja が読めなければ何も出さずに終わる（足りない文は ja の辞書に倒れる）
    process.stderr.write(`torus: cannot read the message dictionary / メッセージの辞書を読めません (${detail})\n`);
    return problems.some((p) => p.lang === "ja") && command === "hook" ? 0 : null;
  }
  process.stderr.write(
    `torus: cannot read the message dictionaries (locales/ja.json, locales/en.json) / メッセージの辞書（locales/ja.json・en.json）を読めません: ${detail}\n`,
  );
  return 2;
}

/** コマンドを振り分ける。終了コードを返す（mcp は動き続けるので -1） */
async function main(argv: string[]): Promise<number> {
  initLangSafely(() => profileFileFromArgs(argv));
  const [command, ...rest] = argv;
  const stopped = dictionaryStop(command);
  if (stopped !== null) return stopped;
  if (command === undefined || HELP_COMMANDS.has(command)) {
    out(usage().trimEnd());
    return 0;
  }
  if (command === "mcp") {
    runMcpServer();
    return -1;
  }
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) throw new Error(t("cli.err.unknownCommand", { command }));
  return run(rest);
}

try {
  const code = await main(process.argv.slice(2));
  if (code >= 0) process.exitCode = code;
} catch (err) {
  process.stderr.write(t("cli.errorPrefix", { message: (err as Error).message }) + "\n");
  process.exitCode = 2;
}
