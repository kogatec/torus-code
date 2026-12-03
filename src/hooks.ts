import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardAttackFiles } from "./core/attack/guard.ts";
import { attackStop } from "./core/attack/stop.ts";
import { check, diffFingerprints, type CheckResult, type Finding } from "./core/checker.ts";
import { takeFirstRunOffer } from "./core/firstrun.ts";
import { matchesAny } from "./core/glob.ts";
import { appendLedger } from "./core/ledger.ts";
import { EDIT_TOOLS, firstProjectRoot, projectOfEdit, startDirs } from "./core/locate.ts";
import { t } from "./core/i18n.ts";
import { languageOf, projectPaths, relativeToRoot, type ProjectPaths } from "./core/paths.ts";
import { checkLock } from "./core/project.ts";
import { renderFileContext, renderFindingsFeedback, renderSessionContext } from "./core/render.ts";
import { loadCompiled, type Compiled } from "./core/resolve.ts";
import {
  cleanupOldSessions,
  listFileStates,
  readFileState,
  readMeta,
  writeFileState,
  writeMeta,
  type FileState,
} from "./core/session.ts";
import { classifyPrompt, renderTaskContext, riskyPrinciples } from "./core/tasks.ts";
import { cleanupVisited, rememberProject, visitedProjects } from "./core/visited.ts";

export interface HookResult {
  stdout?: string;
  exitCode: number;
}

/** 同じ違反でこの回数を超えて止めたら、以後は止めない */
const MAX_BLOCKS = 3;
const REVIEW_LINE_THRESHOLD = 120;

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

function newState(rel: string, existedAtStart: boolean, baseline: string[]): FileState {
  return {
    file: rel,
    existedAtStart,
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
  // 検査そのものが失敗したときは基準を作らない（後で既存の違反を新しいものと取り違えるため）
  if (before && before.errors.length > 0) return withContext("PreToolUse", [policy]);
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

function postToolUse(input: any, paths: ProjectPaths, compiled: Compiled, session: string): HookResult {
  const target = editTarget(input, paths, compiled);
  if (!target) return { exitCode: 0 };
  const written = writtenStrings(input);
  const checked = fs.existsSync(target.abs) ? checkFile(paths, compiled, target.rel) : null;
  if (checked && checked.errors.length > 0) return { exitCode: 0 };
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
      input.tool_name !== "Write",
      after.filter((f) => !addedSet.has(f)).map((f) => f.fingerprint),
    );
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

  const feedback = renderFindingsFeedback(target.rel, [...blocking, ...advisory]);
  let advisoryText = feedback.advisory;
  if (advisoryText && demoted.length) {
    advisoryText += "\n" + t("hook.demoted");
  }
  if (feedback.blocking) {
    const invalid = new Set((checked?.invalidAllows ?? []).map((f) => f.fingerprint));
    let reason = feedback.blocking;
    if (blocking.some((b) => invalid.has(b.fingerprint))) reason += "\n" + t("hook.allowNeedsReason");
    if (advisoryText) reason += "\n\n" + advisoryText;
    return { stdout: JSON.stringify({ decision: "block", reason }), exitCode: 0 };
  }
  if (advisoryText) return { stdout: additionalContext("PostToolUse", advisoryText), exitCode: 0 };
  return { exitCode: 0 };
}

/** 終了時に見るプロジェクト1つ分：このセッションで触った（今もある）ファイルの状態 */
interface StopTarget {
  paths: ProjectPaths;
  compiled: Compiled;
  states: FileState[];
}

/** 終了時に見るプロジェクト：このセッションが作業したもの（記録）と、今いる場所・始めた場所のもの */
function stopTargets(dirs: string[], session: string): StopTarget[] {
  const roots = new Set([...visitedProjects(os.homedir(), session), firstProjectRoot(dirs)]);
  const targets: StopTarget[] = [];
  for (const root of roots) {
    if (root === null) continue;
    const paths = projectPaths(root);
    const states = listFileStates(paths, session).filter((s) => fs.existsSync(path.join(paths.root, s.file)));
    if (states.length === 0) continue;
    try {
      targets.push({ paths, compiled: loadCompiled(paths), states });
    } catch (err) {
      logHookError(root, "stop", err);
    }
  }
  return targets;
}

/** この作業で入り、まだ直っていない必須の違反（3回を超えて止めたものは除く） */
function remainingViolations(target: StopTarget): Finding[] {
  const { paths, compiled, states } = target;
  const result = check(paths, compiled, { paths: states.map((s) => s.file) });
  const remaining: Finding[] = [];
  for (const s of states) {
    const mine = result.findings.filter((f) => f.file === s.file);
    for (const f of diffFingerprints(s.firstBaseline, mine)) {
      if (f.blocking && (s.blockedCounts[f.fingerprint] ?? 0) <= MAX_BLOCKS) remaining.push(f);
    }
  }
  return remaining;
}

function changedLinesOf(target: StopTarget): number {
  return target.states.reduce((sum, s) => sum + s.changedLines, 0);
}

/** レビューを頼むべきプロジェクトがあれば、頼んだと記録して、依頼の文を返す */
function reviewRequest(targets: StopTarget[], session: string): string | null {
  const due = targets.filter((t) => {
    const mode = t.compiled.profile.review;
    const big = mode === "always" || (mode === "auto" && changedLinesOf(t) >= REVIEW_LINE_THRESHOLD);
    return big && !readMeta(t.paths, session).reviewRequested;
  });
  if (due.length === 0) return null;
  for (const t of due) writeMeta(t.paths, session, { ...readMeta(t.paths, session), reviewRequested: true });
  const changedLines = due.reduce((sum, t) => sum + changedLinesOf(t), 0);
  const reason = t("hook.reviewRequest", { lines: changedLines });
  return targets.length > 1 ? `${reason}\n${t("hook.reviewProjects", { list: due.map((x) => x.paths.root).join(t("list.sep")) })}` : reason;
}

const blockWith = (reason: string): HookResult => ({ stdout: JSON.stringify({ decision: "block", reason }), exitCode: 0 });

/**
 * stopHookActive：Stop フックで止めたあとの続き。必須違反・依頼は出し直さないが、
 * 実証された未修正の攻撃だけは（上限の範囲で）止める
 */
function stop(stopHookActive: boolean, dirs: string[], session: string): HookResult {
  const targets = stopTargets(dirs, session);
  if (targets.length === 0) return { exitCode: 0 };
  if (stopHookActive) {
    const unfixed = attackStop(targets, session, true).unfixed;
    return unfixed ? blockWith(unfixed) : { exitCode: 0 };
  }

  // 複数のプロジェクトで作業したときは、どのプロジェクトのファイルか分かるように絶対パスで示す
  const shown = (t: StopTarget, file: string) => (targets.length > 1 ? path.join(t.paths.root, file) : file);
  const lines = targets.flatMap((t) =>
    remainingViolations(t).map((f) => `- ${shown(t, f.file)}:L${f.line} [${f.principle}] ${f.message}`),
  );
  if (lines.length > 0) {
    const reason = t("hook.stopViolations", { list: lines.join("\n") });
    return { stdout: JSON.stringify({ decision: "block", reason }), exitCode: 0 };
  }

  const attack = attackStop(targets, session);
  if (attack.unfixed) return blockWith(attack.unfixed);
  const review = reviewRequest(targets, session);
  const requests = [attack.request, review].filter((r): r is string => r !== null);
  if (requests.length > 0) return blockWith(requests.join("\n\n"));
  for (const t of targets) {
    appendLedger(t.paths, { event: "stop", session, files: t.states.map((s) => s.file), changedLines: changedLinesOf(t) });
  }
  return { exitCode: 0 };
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
  writeMeta(paths, session, { ...meta, policyShown: true });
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

/** どんな例外もここで受け止め、何も出さずに 0 で終わる */
export function runHook(event: string, input: any, env: NodeJS.ProcessEnv): HookResult {
  let root: string | null = null;
  try {
    input = input ?? {};
    const session = typeof input.session_id === "string" && input.session_id ? input.session_id : "unknown";
    const dirs = startDirs(input, env);
    if (event === "session-start") forgetPolicies(session);
    if (event === "pre-tool-use") {
      const denied = guardAttackFiles(input, dirs[0] ?? process.cwd());
      if (denied) return { stdout: denied, exitCode: 0 };
    }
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
