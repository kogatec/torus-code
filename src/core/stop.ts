import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, diffFingerprints, type CheckOptions, type CheckResult, type Finding } from "./checker.ts";
import { appendLedger } from "./ledger.ts";
import { firstProjectRoot } from "./locate.ts";
import { changedOutsideEdits } from "./outside.ts";
import { projectPaths, type ProjectPaths } from "./paths.ts";
import { loadCompiled, type Compiled } from "./resolve.ts";
import { listFileStates, MAX_BLOCKS, readMeta, writeMeta, type FileState } from "./session.ts";
import { visitedProjects } from "./visited.ts";

/**
 * 作業の終わり（Stop フック）に、終了してよいかを決める。この作業で入った必須の違反が残っていれば止め、
 * 変更が大きければ、一度だけレビューを頼む
 */

const REVIEW_LINE_THRESHOLD = 120;

/** 設定を読めないプロジェクトがあったときに呼ぶ（そのプロジェクトは見ずに進む） */
export type StopErrorLog = (root: string, err: unknown) => void;

/** 終了時に見るプロジェクト1つ分：このセッションで触った（今もある）ファイルの状態 */
interface StopTarget {
  paths: ProjectPaths;
  compiled: Compiled;
  states: FileState[];
  /** Edit・Write を通さずに（Bash・エディタなど）変わったファイル */
  outside: string[];
  /** outside を比べた基準のコミット（null はコミットがなく、すべての行が新しい） */
  outsideBase: string | null;
}

/** 終了時に見るプロジェクト：このセッションが作業したもの（記録）と、今いる場所・始めた場所のもの */
function stopTargets(dirs: string[], session: string, logError: StopErrorLog): StopTarget[] {
  const roots = new Set([...visitedProjects(os.homedir(), session), firstProjectRoot(dirs)]);
  const targets: StopTarget[] = [];
  for (const root of roots) {
    if (root === null) continue;
    const paths = projectPaths(root);
    const states = listFileStates(paths, session).filter((s) => fs.existsSync(path.join(paths.root, s.file)));
    // このセッションでこのプロジェクトに初めて触れてから変わったもの（触れていなければ、基準の時刻が今になるので何もない）
    const meta = readMeta(paths, session);
    const recorded = new Set(states.map((s) => s.file));
    const outside = changedOutsideEdits(paths, Date.parse(meta.createdAt), recorded, meta.baseHead);
    if (states.length === 0 && outside.files.length === 0) continue;
    try {
      targets.push({ paths, compiled: loadCompiled(paths), states, outside: outside.files, outsideBase: outside.base });
    } catch (err) {
      logError(root, err);
    }
  }
  return targets;
}

/**
 * 検査する。検査できなかったパックがあれば、止めずに進むが、黙って見逃したことが分かるように記録する
 * （compile で外したルールは warnings で知らせているので記録しない）
 */
function checkTarget(target: StopTarget, opts: CheckOptions, logError: StopErrorLog): CheckResult {
  const result = check(target.paths, target.compiled, opts);
  if (result.packsFailed.length > 0) logError(target.paths.root, new Error(result.errors.join("\n")));
  return result;
}

/** この作業で入り、まだ直っていない必須の違反（3回を超えて止めたものは除く） */
function remainingViolations(target: StopTarget, logError: StopErrorLog): Finding[] {
  const { states } = target;
  // paths が空だとプロジェクト全体の検査になるので、触ったファイルがなければ何もしない
  if (states.length === 0) return [];
  const result = checkTarget(target, { paths: states.map((s) => s.file) }, logError);
  const packOf = new Map(target.compiled.rules.map((r) => [r.id, r.pack]));
  const remaining: Finding[] = [];
  for (const s of states) {
    // 基準に指摘が入っていないパック（partialPacks）の指摘は、この作業で入ったものか分からないので除く
    const unknown = new Set(s.partialPacks ?? []);
    const mine = result.findings.filter((f) => f.file === s.file && !unknown.has(packOf.get(f.ruleId) ?? ""));
    for (const f of diffFingerprints(s.firstBaseline, mine)) {
      if (f.blocking && (s.blockedCounts[f.fingerprint] ?? 0) <= MAX_BLOCKS) remaining.push(f);
    }
  }
  return remaining;
}

/** Edit・Write を通さずに変わったファイルの、基準から変えた行にある必須の違反のうち、まだ知らせていないもの */
function outsideViolations(target: StopTarget, session: string, logError: StopErrorLog): Finding[] {
  if (target.outside.length === 0) return [];
  const result = checkTarget(target, { paths: target.outside, diffBase: target.outsideBase ?? undefined }, logError);
  const notified = new Set(readMeta(target.paths, session).outsideNotified);
  return result.findings.filter((f) => f.blocking && !notified.has(f.fingerprint));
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
  const reason = `[Torus Code] この作業では ${changedLines} 行を変更しました。終了する前に Agent ツールで subagent_type "torus-code:torus-reviewer" を呼んでレビューを受け、必要な修正をしてから、最後に「適用した原則／検査の結果／未解決」を報告してください。`;
  return targets.length > 1 ? `${reason}\n対象のプロジェクト：${due.map((t) => t.paths.root).join("、")}` : reason;
}

/** 止めるなら、その理由の文を返す。止めないなら、プロジェクトごとに作業の記録を ledger に書いて null を返す */
export function stopReason(dirs: string[], session: string, logError: StopErrorLog): string | null {
  const targets = stopTargets(dirs, session, logError);
  if (targets.length === 0) return null;

  // 複数のプロジェクトで作業したときは、どのプロジェクトのファイルか分かるように絶対パスで示す
  const shown = (t: StopTarget, f: Finding) =>
    `- ${targets.length > 1 ? path.join(t.paths.root, f.file) : f.file}:L${f.line} [${f.principle}] ${f.message}`;
  const lines = targets.flatMap((t) => remainingViolations(t, logError).map((f) => shown(t, f)));
  const outsideFound = targets.map((target) => ({ target, findings: outsideViolations(target, session, logError) }));
  const outside = outsideFound.flatMap(({ target, findings }) => findings.map((f) => shown(target, f)));
  const parts: string[] = [];
  if (lines.length > 0) parts.push(`[Torus Code] 終了する前に、この作業で入った必須原則の違反を直してください：\n${lines.join("\n")}`);
  if (outside.length > 0) {
    rememberNotified(outsideFound, session);
    parts.push(
      `[Torus Code] Edit・Write を通さずに変わったファイル（Bash・エディタなど）にも、必須原則の違反があります。この作業で入れたものなら直し、そうでなければユーザーに伝えてください：\n${outside.join("\n")}`,
    );
  }
  if (parts.length > 0) return parts.join("\n\n");

  const review = reviewRequest(targets, session);
  if (review) return review;
  for (const t of targets) {
    const files = t.states.map((s) => s.file);
    appendLedger(t.paths, { event: "stop", session, files, changedLines: changedLinesOf(t), outside: t.outside });
  }
  return null;
}
