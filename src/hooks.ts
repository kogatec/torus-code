import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardProtectedFiles } from "./core/attack/guard.ts";
import { check, HOOK_CHECK_TIMEOUT_MS, type CheckResult, type Finding } from "./core/checker.ts";
import { addedSinceLastEdit, countLines, newState, sortAdded, type SortedFindings } from "./core/editState.ts";
import { takeFirstRunOffer } from "./core/firstrun.ts";
import { parseHookInput, type HookInput } from "./core/hookInput.ts";
import { matchesAny } from "./core/glob.ts";
import { appendLedger } from "./core/ledger.ts";
import { EDIT_TOOLS, firstProjectRoot, projectOfEdit, startDirs } from "./core/locate.ts";
import { t } from "./core/i18n.ts";
import { currentHead } from "./core/git.ts";
import { languageOf, projectPaths, relativeToRoot, type ProjectPaths } from "./core/paths.ts";
import { checkLock } from "./core/project.ts";
import { renderFileContext, renderFindingsFeedback, renderSessionContext } from "./core/render.ts";
import { loadCompiled, type Compiled } from "./core/resolve.ts";
import { cleanupOldSessions, readFileState, readMeta, writeFileState, writeMeta } from "./core/session.ts";
import { stopReason } from "./core/stop.ts";
import { classifyPrompt, renderTaskContext, riskyPrinciples } from "./core/tasks.ts";
import { cleanupVisited, rememberProject, visitedProjects } from "./core/visited.ts";

export interface HookResult {
  stdout?: string;
  exitCode: number;
}

function additionalContext(hookEventName: string, text: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } });
}

/** 渡す文章があれば1つの additionalContext にまとめ、なければ何も出さない */
function withContext(hookEventName: string, parts: (string | null)[]): HookResult {
  const texts = parts.filter((p): p is string => !!p);
  return texts.length ? { stdout: additionalContext(hookEventName, texts.join("\n\n")), exitCode: 0 } : { exitCode: 0 };
}

interface Target {
  rel: string;
  abs: string;
}

/** 検査の対象になる Edit / Write / MultiEdit か */
function editTarget(input: HookInput, paths: ProjectPaths, compiled: Compiled): Target | null {
  if (input.tool_name === undefined || !EDIT_TOOLS.has(input.tool_name)) return null;
  const filePath = input.tool_input?.file_path;
  if (!filePath) return null;
  const abs = path.resolve(input.cwd ?? paths.root, filePath);
  const rel = relativeToRoot(paths.root, abs);
  if (!rel || !languageOf(abs)) return null;
  if (matchesAny(rel, compiled.profile.exclude_paths)) return null;
  return { rel, abs };
}

function checkFile(paths: ProjectPaths, compiled: Compiled, rel: string): CheckResult {
  return check(paths, compiled, { paths: [rel], timeoutMs: HOOK_CHECK_TIMEOUT_MS });
}

/** 知らせに載せる理由（ast-grep の出力は長くなるので、最初の1行を短くして載せる） */
const REASON_MAX_LENGTH = 200;
function shortReason(errors: string[]): string {
  return (errors[0] ?? "").split("\n")[0].slice(0, REASON_MAX_LENGTH);
}

/**
 * 編集したファイルを検査できなかったことを知らせる（止めはしない）。エージェントには毎回、本人にはセッションで1回だけ。
 * 黙って通すと、違反がないのか、確かめていないのかが分からなくなる
 */
function checkFailedNotice(paths: ProjectPaths, session: string, edit: { rel: string; written: string[] }, errors: string[]): HookResult {
  logHookError(paths.root, "post-tool-use", new Error(errors.join("\n")));
  const reason = shortReason(errors);
  const output: { systemMessage?: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } } = {
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: t("hook.checkFailed", { file: edit.rel, reason }) },
  };
  // 書く前の基準を信じられなくなったので、終了時に基準のコミットからの変更行で検査する
  const meta = readMeta(paths, session);
  const uncheckedFiles = meta.uncheckedFiles.includes(edit.rel) ? meta.uncheckedFiles : [...meta.uncheckedFiles, edit.rel];
  writeMeta(paths, session, { ...meta, uncheckedFiles, checkFailureShown: true });
  if (!meta.checkFailureShown) output.systemMessage = t("hook.checkFailedUser", { file: edit.rel, reason });
  // 検査できなかった編集の行も、レビューを頼む目安に数える（基準は変えない）
  const state = readFileState(paths, session, edit.rel);
  if (state) {
    state.changedLines += edit.written.reduce((sum, s) => sum + countLines(s), 0);
    writeFileState(paths, session, state);
  }
  rememberProject(os.homedir(), session, paths.root);
  return { stdout: JSON.stringify(output), exitCode: 0 };
}

/** 書き込んだ文字列（Write の content、Edit の new_string、MultiEdit の各 new_string） */
function writtenStrings(input: HookInput): string[] {
  const ti = input.tool_input;
  if (!ti) return [];
  const out: string[] = [];
  if (ti.content !== undefined) out.push(ti.content);
  if (ti.new_string !== undefined) out.push(ti.new_string);
  for (const e of ti.edits) out.push(e.new_string);
  return out;
}

function preToolUse(input: HookInput, paths: ProjectPaths, compiled: Compiled, session: string): HookResult {
  const target = editTarget(input, paths, compiled);
  if (!target) return { exitCode: 0 };
  // このプロジェクトで最初の編集なら、方針（L0）も添える（依頼より先に編集した、途中でフォルダを移った、など）
  const policy = claimPolicy(paths, session, false) ? policyText(paths, compiled) : null;
  const exists = fs.existsSync(target.abs);
  const before = exists ? checkFile(paths, compiled, target.rel) : null;
  // 検査そのものが失敗したときは基準を作らない（後で既存の違反を新しいものと取り違えるため）。知らせは書いた後の検査で出す
  if (before && before.errors.length > 0) {
    logHookError(paths.root, "pre-tool-use", new Error(before.errors.join("\n")));
    return withContext("PreToolUse", [policy]);
  }
  const fingerprints = before ? before.findings.map((f) => f.fingerprint) : [];
  const state = readFileState(paths, session, target.rel) ?? newState(target.rel, exists, fingerprints);
  state.lastBaseline = fingerprints;
  let fileContext: string | null = null;
  if (!state.contextShown) {
    fileContext = renderFileContext(compiled, target.rel);
    state.contextShown = true;
  }
  writeFileState(paths, session, state);
  rememberProject(os.homedir(), session, paths.root);
  return withContext("PreToolUse", [policy, fileContext]);
}

/** 仕分けた指摘から返事を作る。止めるものがあれば理由を、知らせるだけなら文脈を返す */
function findingsResult(rel: string, sorted: SortedFindings, invalidAllows: Finding[]): HookResult {
  const feedback = renderFindingsFeedback(rel, [...sorted.blocking, ...sorted.advisory]);
  let advisoryText = feedback.advisory;
  if (advisoryText && sorted.demoted.length) advisoryText += "\n" + t("hook.demoted");
  if (feedback.blocking) {
    const invalid = new Set(invalidAllows.map((f) => f.fingerprint));
    let reason = feedback.blocking;
    if (sorted.blocking.some((b) => invalid.has(b.fingerprint))) reason += "\n" + t("hook.allowNeedsReason");
    if (advisoryText) reason += "\n\n" + advisoryText;
    return { stdout: JSON.stringify({ decision: "block", reason }), exitCode: 0 };
  }
  if (advisoryText) return { stdout: additionalContext("PostToolUse", advisoryText), exitCode: 0 };
  return { exitCode: 0 };
}

function postToolUse(input: HookInput, paths: ProjectPaths, compiled: Compiled, session: string): HookResult {
  const target = editTarget(input, paths, compiled);
  if (!target) return { exitCode: 0 };
  const written = writtenStrings(input);
  const checked = fs.existsSync(target.abs) ? checkFile(paths, compiled, target.rel) : null;
  // 基準は更新しない（失敗した検査の結果を基準にすると、次の編集で既存の違反を新しいものと取り違える）
  if (checked && checked.errors.length > 0) return checkFailedNotice(paths, session, { rel: target.rel, written }, checked.errors);
  const after = checked?.findings ?? [];
  const edit = { rel: target.rel, written, isWrite: input.tool_name === "Write" };
  const { state, added } = addedSinceLastEdit(readFileState(paths, session, target.rel), after, edit);
  state.changedLines += written.reduce((sum, s) => sum + countLines(s), 0);
  const sorted = sortAdded(added, state);
  state.lastBaseline = after.map((f) => f.fingerprint);
  writeFileState(paths, session, state);
  // 終了時の検査が、始めた場所と違うプロジェクトでも見つけられるように記録する
  rememberProject(os.homedir(), session, paths.root);
  appendLedger(paths, {
    event: "edit",
    session,
    file: target.rel,
    new: added.map((f) => ({ principle: f.principle, ruleId: f.ruleId, line: f.line, blocking: f.blocking })),
    after: after.length,
  });
  return findingsResult(target.rel, sorted, checked?.invalidAllows ?? []);
}

/** stopHookActive：Stop フックで止めたあとの続き。必須違反・依頼は出し直さないが、実証された未修正の攻撃だけは止める */
function stop(stopHookActive: boolean, dirs: string[], session: string): HookResult {
  // 検査できなかったプロジェクト（設定を読めない・ast-grep が失敗した・締め切りを過ぎた）は、記録に残したうえで本人にも知らせる
  const failed = new Set<string>();
  const logError = (root: string, err: unknown) => {
    logHookError(root, "stop", err);
    failed.add(root);
  };
  const reason = stopReason(dirs, session, logError, { stopHookActive });
  const unannounced = [...failed].filter((root) => claimStopNotice(root, session));
  const systemMessage = unannounced.length > 0 ? t("hook.stopCheckFailed", { list: unannounced.join(t("list.sep")) }) : undefined;
  if (reason) return { stdout: JSON.stringify({ decision: "block", reason, systemMessage }), exitCode: 0 };
  return systemMessage ? { stdout: JSON.stringify({ systemMessage }), exitCode: 0 } : { exitCode: 0 };
}

/** 終了時の検査ができなかったことを、このプロジェクトで本人にまだ知らせていなければ、知らせたと記録して true（記録できなくても知らせる） */
function claimStopNotice(root: string, session: string): boolean {
  try {
    const paths = projectPaths(root);
    const meta = readMeta(paths, session);
    if (meta.stopFailureShown) return false;
    writeMeta(paths, session, { ...meta, stopFailureShown: true });
  } catch {
    // 記録を読み書きできないときは、知らせるほうに倒す
  }
  return true;
}

/** 方針（L0）に、設定の注意と lock.json の問題を添えた文章 */
function policyText(paths: ProjectPaths, compiled: Compiled): string {
  let text = renderSessionContext(compiled);
  const notes = [...compiled.warnings, ...checkLock(paths).problems];
  if (notes.length) text += "\n\n" + notes.map((n) => t("label.note", { text: n })).join("\n");
  return text;
}

/**
 * このセッションで、このプロジェクトの方針（または設定を読めないことの知らせ）を今渡すなら true を返し、渡したと記録する。
 * セッションの開始時（force）は必ず渡す。それ以外はまだ渡していないときだけ（途中でフォルダを移ってきたときなど）
 */
function claimPolicy(paths: ProjectPaths, session: string, force: boolean): boolean {
  const meta = readMeta(paths, session);
  if (meta.policyShown && !force) return false;
  // 初めて触れたときの HEAD を残す（終了時に、作業中にコミットしたファイルも見るため）
  const baseHead = meta.baseHead === undefined ? currentHead(paths.root) : meta.baseHead;
  writeMeta(paths, session, { ...meta, policyShown: true, baseHead });
  rememberProject(os.homedir(), session, paths.root);
  return true;
}

/** セッションの開始・再開・圧縮のあとは文脈が入れ替わるので、作業したどのプロジェクトにも方針を渡し直す */
function forgetPolicies(session: string): void {
  const home = os.homedir();
  cleanupVisited(home);
  for (const root of visitedProjects(home, session)) {
    const paths = projectPaths(root);
    const meta = readMeta(paths, session);
    if (meta.policyShown) writeMeta(paths, session, { ...meta, policyShown: false });
  }
}

function sessionStart(paths: ProjectPaths, compiled: Compiled, session: string): HookResult {
  cleanupOldSessions(paths);
  claimPolicy(paths, session, true);
  return { stdout: additionalContext("SessionStart", policyText(paths, compiled)), exitCode: 0 };
}

function userPromptSubmit(prompt: unknown, paths: ProjectPaths, compiled: Compiled, session: string): HookResult {
  // セッションの途中でこのプロジェクトに来た（フォルダを移った）なら、方針（L0）をここで渡す
  const policy = claimPolicy(paths, session, false) ? policyText(paths, compiled) : null;
  const text = typeof prompt === "string" ? prompt : "";
  const task = text ? renderTaskContext(classifyPrompt(text), riskyPrinciples(text), compiled) : null;
  return withContext("UserPromptSubmit", [policy, task]);
}

/** 未設定のプロジェクトでは、最初の依頼でだけ初回設定を案内する（以後は /torus-code:style などで変える） */
function firstRunOffer(dir: string): HookResult {
  const text = takeFirstRunOffer(dir, os.homedir());
  return text ? { stdout: additionalContext("UserPromptSubmit", text), exitCode: 0 } : { exitCode: 0 };
}

/** 文脈を渡せるフック（それ以外のフックでは、設定を読めなくても何も出さない） */
const CONTEXT_EVENT_NAMES: Record<string, string> = {
  "session-start": "SessionStart",
  "user-prompt-submit": "UserPromptSubmit",
  "pre-tool-use": "PreToolUse",
};

/**
 * 設定を読めないと検査が黙って止まるので、理由を知らせる。セッションの開始時と、セッションの途中で
 * そのプロジェクトに初めて触れたとき（依頼・編集）に1回だけ（依頼や編集のたびには繰り返さない）
 */
function configErrorNotice(event: string, paths: ProjectPaths, session: string, err: unknown): HookResult {
  const hookEventName = CONTEXT_EVENT_NAMES[event];
  if (!hookEventName || !claimPolicy(paths, session, event === "session-start")) return { exitCode: 0 };
  const reason = err instanceof Error ? err.message : String(err);
  const message = t("hook.configError", { reason });
  return { stdout: additionalContext(hookEventName, message), exitCode: 0 };
}

function logHookError(root: string | null, event: string, err: unknown): void {
  if (!root) return;
  try {
    const paths = projectPaths(root);
    fs.mkdirSync(paths.cacheDir, { recursive: true });
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    fs.appendFileSync(path.join(paths.cacheDir, "hook-errors.log"), `${new Date().toISOString()}\t${event}\t${detail}\n`);
  } catch {
    // ログを書けなくても、セッションは壊さない
  }
}

/**
 * フックが例外で終わったとき。編集の後と終了時は、検査できなかったことを知らせる（黙って通すと、違反がないのか
 * 確かめていないのかが分からない）。止めはしない。それ以外のフックは何も出さない
 */
function crashNotice(event: string, err: unknown): HookResult {
  const reason = shortReason([err instanceof Error ? err.message : String(err)]);
  const systemMessage = t("hook.crashedUser", { reason });
  if (event === "post-tool-use") {
    const hookSpecificOutput = { hookEventName: "PostToolUse", additionalContext: t("hook.crashed", { reason }) };
    return { stdout: JSON.stringify({ systemMessage, hookSpecificOutput }), exitCode: 0 };
  }
  if (event === "stop") return { stdout: JSON.stringify({ systemMessage }), exitCode: 0 };
  return { exitCode: 0 };
}

/** どんな例外もここで受け止め、0 で終わる（編集の後と終了時は、検査できなかったことを知らせる） */
export function runHook(event: string, raw: unknown, env: NodeJS.ProcessEnv): HookResult {
  let root: string | null = null;
  try {
    // 入力は入口で形を確かめ、内側には確かめた値だけを渡す
    const input = parseHookInput(raw);
    const session = input.session_id;
    const dirs = startDirs(input, env);
    if (event === "session-start") forgetPolicies(session);
    if (event === "pre-tool-use") {
      const denied = guardProtectedFiles(input, dirs[0] ?? process.cwd());
      if (denied) return { stdout: denied, exitCode: 0 };
    }
    if (event === "stop") return stop(input.stop_hook_active, dirs, session);
    // 編集はファイルの場所でプロジェクトを決める（セッションを始めた場所と違うプロジェクトでも検査する）
    const editing = event === "pre-tool-use" || event === "post-tool-use";
    root = editing ? projectOfEdit(input, dirs) : firstProjectRoot(dirs);
    if (!root) return event === "user-prompt-submit" ? firstRunOffer(dirs[0] ?? process.cwd()) : { exitCode: 0 };
    const paths = projectPaths(root);
    let compiled: Compiled;
    try {
      compiled = loadCompiled(paths);
    } catch (err) {
      logHookError(root, event, err);
      return configErrorNotice(event, paths, session, err);
    }
    switch (event) {
      case "session-start":
        return sessionStart(paths, compiled, session);
      case "user-prompt-submit":
        return userPromptSubmit(input.prompt, paths, compiled, session);
      case "pre-tool-use":
        return preToolUse(input, paths, compiled, session);
      case "post-tool-use":
        return postToolUse(input, paths, compiled, session);
      default:
        return { exitCode: 0 };
    }
  } catch (err) {
    logHookError(root, event, err);
    return crashNotice(event, err);
  }
}
