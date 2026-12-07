import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, diffFingerprints, type CheckResult, type Finding } from "./core/checker.ts";
import { takeFirstRunOffer } from "./core/firstrun.ts";
import { matchesAny } from "./core/glob.ts";
import { appendLedger } from "./core/ledger.ts";
import { EDIT_TOOLS, firstProjectRoot, projectOfEdit, startDirs } from "./core/locate.ts";
import { currentHead } from "./core/git.ts";
import { ensureOwnDir, languageOf, projectPaths, relativeToRoot, type ProjectPaths } from "./core/paths.ts";
import { checkLock } from "./core/project.ts";
import { renderFileContext, renderFindingsFeedback, renderSessionContext } from "./core/render.ts";
import { loadCompiled, type Compiled } from "./core/resolve.ts";
import {
  cleanupOldSessions,
  MAX_BLOCKS,
  readFileState,
  readMeta,
  writeFileState,
  writeMeta,
  type FileState,
} from "./core/session.ts";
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
function editTarget(input: any, paths: ProjectPaths, compiled: Compiled): Target | null {
  if (!EDIT_TOOLS.has(input?.tool_name)) return null;
  const filePath = input.tool_input?.file_path;
  if (typeof filePath !== "string" || !filePath) return null;
  const abs = path.resolve(typeof input.cwd === "string" ? input.cwd : paths.root, filePath);
  const rel = relativeToRoot(paths.root, abs);
  if (!rel || !languageOf(abs)) return null;
  if (matchesAny(rel, compiled.profile.exclude_paths)) return null;
  return { rel, abs };
}

/**
 * 検査できなかったパック（ast-grep が失敗した・設定がない）を返し、あれば理由を hook-errors.log に残す。
 * compile で外したルール（errors には入る）は毎回同じなので、基準を作る妨げにせず、warnings で知らせているので記録もしない
 */
/**
 * 作業の記録（ファイルの状態・作業したプロジェクト・ledger）を書く。書けなくても（キャッシュが壊れているなど）止める判断や
 * 案内は返せるよう、失敗は hook-errors.log に残すだけにする
 */
function keepRecords(root: string, event: string, write: () => void): void {
  try {
    write();
  } catch (err) {
    logHookError(root, event, err);
  }
}

function failedPacks(root: string, event: string, result: CheckResult | null): string[] {
  if (result === null || result.packsFailed.length === 0) return [];
  logHookError(root, event, result.errors.join("\n"));
  return result.packsFailed;
}

function checkFile(paths: ProjectPaths, compiled: Compiled, rel: string): CheckResult {
  return check(paths, compiled, { paths: [rel] });
}

/** 書き込んだ文字列（Write の content、Edit の new_string、MultiEdit の各 new_string） */
function writtenStrings(input: any): string[] {
  const ti = input?.tool_input ?? {};
  const out: string[] = [];
  if (typeof ti.content === "string") out.push(ti.content);
  if (typeof ti.new_string === "string") out.push(ti.new_string);
  if (Array.isArray(ti.edits)) {
    for (const e of ti.edits) if (typeof e?.new_string === "string") out.push(e.new_string);
  }
  return out;
}

function countLines(s: string): number {
  if (s === "") return 0;
  return s.split("\n").length - (s.endsWith("\n") ? 1 : 0);
}

function newState(rel: string, baseline: string[]): FileState {
  return {
    file: rel,
    firstBaseline: baseline,
    lastBaseline: baseline,
    blockedCounts: {},
    changedLines: 0,
    contextShown: false,
  };
}

function preToolUse(input: any, paths: ProjectPaths, compiled: Compiled, session: string): HookResult {
  const target = editTarget(input, paths, compiled);
  if (!target) return { exitCode: 0 };
  // このプロジェクトで最初の編集なら、方針（L0）も添える（依頼より先に編集した、途中でフォルダを移った、など）
  const policy = claimPolicy(paths, session, false) ? policyText(paths, compiled) : null;
  const exists = fs.existsSync(target.abs);
  const before = exists ? checkFile(paths, compiled, target.rel) : null;
  // 検査できなかったパックがあれば基準を作らない（そのパックの既存の違反が基準から抜け、編集後に新しいものと取り違えるため）
  if (failedPacks(paths.root, "pre-tool-use", before).length > 0) return withContext("PreToolUse", [policy]);
  const fingerprints = before ? before.findings.map((f) => f.fingerprint) : [];
  const state = readFileState(paths, session, target.rel) ?? newState(target.rel, fingerprints);
  state.lastBaseline = fingerprints;
  let fileContext: string | null = null;
  if (!state.contextShown) {
    fileContext = renderFileContext(compiled, target.rel);
    state.contextShown = true;
  }
  keepRecords(paths.root, "pre-tool-use", () => {
    writeFileState(paths, session, state);
    rememberProject(os.homedir(), session, paths.root);
  });
  return withContext("PreToolUse", [policy, fileContext]);
}

function postToolUse(input: any, paths: ProjectPaths, compiled: Compiled, session: string): HookResult {
  const target = editTarget(input, paths, compiled);
  if (!target) return { exitCode: 0 };
  const written = writtenStrings(input);
  const checked = fs.existsSync(target.abs) ? checkFile(paths, compiled, target.rel) : null;
  const failed = failedPacks(paths.root, "post-tool-use", checked);
  // どのパックも検査できなかったときは、比べるものがない。一部のパックだけなら、検査できたパックの結果で続ける
  if (failed.length > 0 && checked?.packsScanned.length === 0) return { exitCode: 0 };
  const after = checked?.findings ?? [];
  let state = readFileState(paths, session, target.rel);
  let added: Finding[];
  if (state) {
    added = diffFingerprints(state.lastBaseline, after);
  } else {
    // 直前のフックが動かなかった場合：書き込んだ文字列に含まれる指摘だけを新しいものとみなす
    added = after.filter((f) => f.snippet !== "" && written.some((s) => s.includes(f.snippet)));
    const addedSet = new Set(added);
    state = newState(
      target.rel,
      after.filter((f) => !addedSet.has(f)).map((f) => f.fingerprint),
    );
    // 検査できなかったパックの既存の違反は基準に入っていないので、終了時に新しいものと取り違えないよう記録する
    if (failed.length > 0) state.partialPacks = failed;
  }
  state.changedLines += written.reduce((sum, s) => sum + countLines(s), 0);

  const blocking: Finding[] = [];
  const advisory: Finding[] = [];
  const demoted: Finding[] = [];
  const counted = new Set<string>();
  for (const f of added) {
    if (!f.blocking) {
      advisory.push(f);
      continue;
    }
    if (!counted.has(f.fingerprint)) {
      counted.add(f.fingerprint);
      state.blockedCounts[f.fingerprint] = (state.blockedCounts[f.fingerprint] ?? 0) + 1;
    }
    if (state.blockedCounts[f.fingerprint] > MAX_BLOCKS) {
      demoted.push(f);
      advisory.push({ ...f, blocking: false });
    } else {
      blocking.push(f);
    }
  }
  // 一部のパックを検査できなかった結果は、次の編集の基準にしない（前の基準のまま比べる）
  if (failed.length === 0) state.lastBaseline = after.map((f) => f.fingerprint);
  const recorded = state;
  keepRecords(paths.root, "post-tool-use", () => {
    writeFileState(paths, session, recorded);
    // 終了時の検査が、始めた場所と違うプロジェクトでも見つけられるように記録する
    rememberProject(os.homedir(), session, paths.root);
    appendLedger(paths, {
      event: "edit",
      session,
      file: target.rel,
      new: added.map((f) => ({ principle: f.principle, ruleId: f.ruleId, line: f.line, blocking: f.blocking })),
      after: after.length,
    });
  });

  const feedback = renderFindingsFeedback(target.rel, [...blocking, ...advisory]);
  let advisoryText = feedback.advisory;
  if (advisoryText && demoted.length) {
    advisoryText +=
      "\n同じ違反を3回止めたため、以後は止めません。直せない理由をユーザーに説明するか、torus-allow を書いてください";
  }
  if (feedback.blocking) {
    const invalid = new Set((checked?.invalidAllows ?? []).map((f) => f.fingerprint));
    let reason = feedback.blocking;
    if (blocking.some((b) => invalid.has(b.fingerprint))) reason += "\ntorus-allow には理由が必要です。`torus-allow ID: 理由` の形で書いてください。";
    if (advisoryText) reason += "\n\n" + advisoryText;
    return { stdout: JSON.stringify({ decision: "block", reason }), exitCode: 0 };
  }
  if (advisoryText) return { stdout: additionalContext("PostToolUse", advisoryText), exitCode: 0 };
  return { exitCode: 0 };
}

/** stopHookActive：Stop フックで止めたあとの続き（もう一度は止めない） */
function stop(stopHookActive: boolean, dirs: string[], session: string): HookResult {
  if (stopHookActive) return { exitCode: 0 };
  const reason = stopReason(dirs, session, (root, err) => logHookError(root, "stop", err));
  return reason ? { stdout: JSON.stringify({ decision: "block", reason }), exitCode: 0 } : { exitCode: 0 };
}

/** 方針（L0）に、設定の注意と lock.json の問題を添えた文章 */
function policyText(paths: ProjectPaths, compiled: Compiled): string {
  let text = renderSessionContext(compiled);
  const notes = [...compiled.warnings, ...checkLock(paths).problems];
  if (notes.length) text += "\n\n" + notes.map((n) => `注意：${n}`).join("\n");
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
  const text = [
    "[Torus Code] 設定を読めないため、このセッションでは自動検査が止まっています。",
    `理由：${reason}`,
    "`torus status` で確認し、.torus/profile.yaml などを直してください。直すまで、ファイルを書いても検査されません。",
  ].join("\n");
  return { stdout: additionalContext(hookEventName, text), exitCode: 0 };
}

function logHookError(root: string | null, event: string, err: unknown): void {
  if (!root) return;
  try {
    const paths = projectPaths(root);
    // キャッシュのフォルダがファイルやリンクに替わっていても、作り直して書く
    const log = path.join(ensureOwnDir(paths.torusDir, "cache"), "hook-errors.log");
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    fs.appendFileSync(log, `${new Date().toISOString()}\t${event}\t${detail}\n`);
  } catch {
    // ログを書けなくても、セッションは壊さない
  }
}

/** どんな例外もここで受け止め、何も出さずに 0 で終わる */
export function runHook(event: string, input: any, env: NodeJS.ProcessEnv): HookResult {
  let root: string | null = null;
  try {
    input = input ?? {};
    const session = typeof input.session_id === "string" && input.session_id ? input.session_id : "unknown";
    const dirs = startDirs(input, env);
    if (event === "session-start") forgetPolicies(session);
    if (event === "stop") return stop(input.stop_hook_active === true, dirs, session);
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
    return { exitCode: 0 };
  }
}
