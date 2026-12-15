import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, diffFingerprints, emptyResult, HOOK_CHECK_TIMEOUT_MS, type CheckOptions, type CheckResult, type Finding } from "./checker.ts";
import { attackStop } from "./attack/index.ts";
import { t } from "./i18n.ts";
import { appendLedger } from "./ledger.ts";
import { firstProjectRoot } from "./locate.ts";
import { changedOutsideEdits } from "./outside.ts";
import { projectPaths, type ProjectPaths } from "./paths.ts";
import { loadCompiled, type Compiled } from "./resolve.ts";
import { listFileStates, MAX_BLOCKS, readMeta, staleStateFiles, writeMeta, type FileState } from "./session.ts";
import { visitedProjects } from "./visited.ts";

/**
 * 作業の終わり（Stop フック）に、終了してよいかを決める。この作業で入った必須の違反が残っていれば止め、
 * 変更が大きければ、一度だけレビューを頼む
 */

const REVIEW_LINE_THRESHOLD = 120;
/** 終了時の検査全体の締め切り。Stop フックの上限（hooks.json の 60 秒）の内側にし、打ち切られる前に知らせる余裕を残す */
export const STOP_BUDGET_MS = 45 * 1000;

/** 検査できなかったプロジェクトがあったときに呼ぶ（そのプロジェクトは見ずに進むが、記録して本人に知らせる） */
export type StopErrorLog = (root: string, err: unknown) => void;

/** 終了時に見るプロジェクト1つ分：このセッションで触った（今もある）ファイルの状態 */
export interface StopTarget {
  paths: ProjectPaths;
  compiled: Compiled;
  states: FileState[];
  /** Edit・Write を通さずに（Bash・エディタなど）変わったファイル */
  outside: string[];
  /**
   * 書く前の基準を信じられないファイル：編集の検査ができなかったもの、版の違う記録しかないもの。
   * 記録の基準ではなく、作業を始めた時点のコミット（outsideBase）からの変更行で検査する
   */
  unchecked: string[];
  /** outside・unchecked を比べた基準のコミット（null はコミットがなく、すべての行が新しい） */
  outsideBase: string | null;
  /** git のリポジトリか（git の外では、基準と比べられない） */
  inGit: boolean;
}

/** 終了時の検査の1回分の進め方：記録の書き方と、締め切り */
interface StopContext {
  session: string;
  logError: StopErrorLog;
  /** 締め切りの時刻（now() と同じ単位のミリ秒） */
  deadline: number;
  now: () => number;
}

/** このセッションで基準を信じられないファイル（今もあるものだけ） */
function uncheckedFiles(paths: ProjectPaths, session: string): string[] {
  const meta = readMeta(paths, session);
  const files = new Set([...meta.uncheckedFiles, ...staleStateFiles(paths, session)]);
  return [...files].filter((f) => fs.existsSync(path.join(paths.root, f))).sort();
}

/** 終了時に見るプロジェクト：このセッションが作業したもの（記録）と、今いる場所・始めた場所のもの */
function stopTargets(dirs: string[], session: string, logError: StopErrorLog): StopTarget[] {
  const roots = new Set([...visitedProjects(os.homedir(), session), firstProjectRoot(dirs)]);
  const targets: StopTarget[] = [];
  for (const root of roots) {
    if (root === null) continue;
    const paths = projectPaths(root);
    const states = listFileStates(paths, session).filter((s) => fs.existsSync(path.join(paths.root, s.file)));
    const unchecked = uncheckedFiles(paths, session);
    // このセッションでこのプロジェクトに初めて触れてから変わったもの（触れていなければ、基準の時刻が今になるので何もない）
    const meta = readMeta(paths, session);
    const recorded = new Set([...states.map((s) => s.file), ...unchecked]);
    const outside = changedOutsideEdits(paths, Date.parse(meta.createdAt), recorded, meta.baseHead);
    if (states.length === 0 && outside.files.length === 0 && unchecked.length === 0) continue;
    try {
      targets.push({
        paths,
        compiled: loadCompiled(paths),
        states,
        outside: outside.files,
        unchecked,
        outsideBase: outside.base,
        inGit: outside.inGit,
      });
    } catch (err) {
      logError(root, err);
    }
  }
  return targets;
}

/**
 * 検査する。検査そのものが失敗したり、締め切りを過ぎていたりしたら、止めずに進むが、
 * 黙って見逃したことにならないよう記録する（本人にも知らせる）
 */
function checkTarget(target: StopTarget, opts: CheckOptions, ctx: StopContext): CheckResult {
  const left = ctx.deadline - ctx.now();
  if (left <= 0) {
    const result = emptyResult();
    result.errors.push(t("hook.stopOutOfTime"));
    ctx.logError(target.paths.root, new Error(result.errors[0]));
    return result;
  }
  const result = check(target.paths, target.compiled, { ...opts, timeoutMs: Math.min(HOOK_CHECK_TIMEOUT_MS, left) });
  if (result.errors.length > 0) ctx.logError(target.paths.root, new Error(result.errors.join("\n")));
  return result;
}

/** この作業で入り、まだ直っていない必須の違反（3回を超えて止めたものと、基準を信じられないファイルは除く） */
function remainingViolations(target: StopTarget, ctx: StopContext): Finding[] {
  const states = target.states.filter((s) => !target.unchecked.includes(s.file));
  // paths が空だとプロジェクト全体の検査になるので、触ったファイルがなければ何もしない
  if (states.length === 0) return [];
  const result = checkTarget(target, { paths: states.map((s) => s.file) }, ctx);
  const remaining: Finding[] = [];
  for (const s of states) {
    const mine = result.findings.filter((f) => f.file === s.file);
    for (const f of diffFingerprints(s.firstBaseline, mine)) {
      if (f.blocking && (s.blockedCounts[f.fingerprint] ?? 0) <= MAX_BLOCKS) remaining.push(f);
    }
  }
  return remaining;
}

/** files の、基準のコミットから変えた行にある必須の違反のうち、まだ知らせていないもの */
function changedLineViolations(target: StopTarget, files: string[], ctx: StopContext): Finding[] {
  if (files.length === 0) return [];
  const result = checkTarget(target, { paths: files, diffBase: target.outsideBase ?? undefined }, ctx);
  const notified = new Set(readMeta(target.paths, ctx.session).outsideNotified);
  return result.findings.filter((f) => f.blocking && !notified.has(f.fingerprint));
}

/** 基準を信じられないファイルの違反。git の外では比べる基準がないので、確かめられなかったと記録する（本人に知らせる） */
function uncheckedViolations(target: StopTarget, ctx: StopContext): Finding[] {
  if (target.unchecked.length === 0) return [];
  if (!target.inGit) {
    ctx.logError(target.paths.root, new Error(t("hook.stopUnverified", { list: target.unchecked.join(", ") })));
    return [];
  }
  return changedLineViolations(target, target.unchecked, ctx);
}

/** 知らせた違反の指紋を残す（同じ違反で止めるのは1回だけにし、利用者がエディタで入れたものでも止め続けない） */
function rememberNotified(found: { target: StopTarget; findings: Finding[] }[], session: string): void {
  for (const { target, findings } of found) {
    if (findings.length === 0) continue;
    const meta = readMeta(target.paths, session);
    writeMeta(target.paths, session, { ...meta, outsideNotified: [...meta.outsideNotified, ...findings.map((f) => f.fingerprint)] });
  }
}

function changedLinesOf(target: StopTarget): number {
  return target.states.reduce((sum, s) => sum + s.changedLines, 0);
}

/** レビューを頼むべきプロジェクトがあれば、頼んだと記録して、依頼の文を返す */
function reviewRequest(targets: StopTarget[], session: string): string | null {
  const due = targets.filter((t) => {
    // Edit・Write での変更がない（Bash・エディタでの変更だけの）プロジェクトには頼まない
    if (t.states.length === 0) return false;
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

/** 必須の違反の知らせ（この作業で入ったもの・Edit・Write を通さずに入ったもの・基準を信じられないファイルのもの）。なければ空 */
function violationParts(targets: StopTarget[], ctx: StopContext): string[] {
  // 複数のプロジェクトで作業したときは、どのプロジェクトのファイルか分かるように絶対パスで示す
  const shown = (t: StopTarget, f: Finding) =>
    `- ${targets.length > 1 ? path.join(t.paths.root, f.file) : f.file}:L${f.line} [${f.principle}] ${f.message}`;
  const listOf = (found: { target: StopTarget; findings: Finding[] }[]) =>
    found.flatMap(({ target, findings }) => findings.map((f) => shown(target, f)));
  const lines = targets.flatMap((t) => remainingViolations(t, ctx).map((f) => shown(t, f)));
  const outsideFound = targets.map((target) => ({ target, findings: changedLineViolations(target, target.outside, ctx) }));
  const uncheckedFound = targets.map((target) => ({ target, findings: uncheckedViolations(target, ctx) }));
  const parts: string[] = [];
  if (lines.length > 0) parts.push(t("hook.stopViolations", { list: lines.join("\n") }));
  const outside = listOf(outsideFound);
  if (outside.length > 0) parts.push(t("hook.stopOutside", { list: outside.join("\n") }));
  const unchecked = listOf(uncheckedFound);
  if (unchecked.length > 0) parts.push(t("hook.stopUnchecked", { list: unchecked.join("\n") }));
  if (outside.length > 0 || unchecked.length > 0) rememberNotified([...outsideFound, ...uncheckedFound], ctx.session);
  return parts;
}

/**
 * 止めるなら、その理由の文を返す。止める順序は 必須違反 → 攻撃の止め → 攻撃・レビューの依頼。止めないなら、プロジェクトごとに作業の記録を ledger に書いて null を返す。
 * now は締め切りを計る時計（試験で差し替える）
 */
export function stopReason(
  dirs: string[],
  session: string,
  logError: StopErrorLog,
  opts: { stopHookActive?: boolean; now?: () => number } = {},
): string | null {
  const targets = stopTargets(dirs, session, logError);
  if (targets.length === 0) return null;
  // Stop フックで止めたあとの続き：必須違反・依頼は出し直さないが、実証された未修正の攻撃だけは（上限の範囲で）止める
  if (opts.stopHookActive) return attackStop(targets, session, true).unfixed;

  const now = opts.now ?? Date.now;
  const ctx: StopContext = { session, logError, deadline: now() + STOP_BUDGET_MS, now };
  const parts = violationParts(targets, ctx);
  if (parts.length > 0) return parts.join("\n\n");

  const attack = attackStop(targets, session);
  if (attack.unfixed) return attack.unfixed;
  const review = reviewRequest(targets, session);
  const requests = [attack.request, review].filter((r): r is string => r !== null);
  if (requests.length > 0) return requests.join("\n\n");
  for (const t of targets) {
    const files = t.states.map((s) => s.file);
    appendLedger(t.paths, { event: "stop", session, files, changedLines: changedLinesOf(t), outside: t.outside });
  }
  return null;
}
