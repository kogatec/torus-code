import fs from "node:fs";
import path from "node:path";
import { git } from "../git.ts";
import { t } from "../i18n.ts";
import { languageOf, type ProjectPaths } from "../paths.ts";
import type { Profile } from "../profile.ts";
import { readMeta, writeMeta, type FileState, type SessionMeta } from "../session.ts";
import { detectAreas } from "./areas.ts";
import { ATTACK_EVERY, ATTACK_LIMITS, ATTACK_REGISTRY_FILE, MAX_ATTACK_BLOCKS } from "./limits.ts";
import { readRegistry } from "./registry.ts";
import type { AttackEntry, AreaCategory } from "./types.ts";
import { countWork, materialCommand, restartWindow } from "./window.ts";

/** 終了時に見るプロジェクト1つ分（hooks.ts の StopTarget の、ここで使う部分だけ） */
export interface AttackStopTarget {
  paths: ProjectPaths;
  compiled: { profile: Pick<Profile, "attackMode" | "attackEvery"> };
  states: FileState[];
}

function disabled(env: NodeJS.ProcessEnv): boolean {
  return env.TORUS_ATTACK_DISABLE === "1" || env.TORUS_ATTACK === "1";
}

/** 登録簿・メタの読み書きに失敗しても、セッションは壊さない（記録だけ残して null に倒す） */
function logError(target: AttackStopTarget, err: unknown): void {
  try {
    fs.mkdirSync(target.paths.cacheDir, { recursive: true });
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    fs.appendFileSync(path.join(target.paths.cacheDir, "hook-errors.log"), `${new Date().toISOString()}\tattack-stop\t${detail}\n`);
  } catch {
    // ログを書けなくても、セッションは壊さない
  }
}

/** 実証された未修正の攻撃のうち、まだこのセッションで止める余地があるもの */
function blockable(target: AttackStopTarget, session: string, attacks: AttackEntry[]): AttackEntry[] {
  const blocked = readMeta(target.paths, session).attackBlocked;
  return attacks.filter(
    (a) => a.status === "demonstrated" && a.rounds < ATTACK_LIMITS.maxFixRounds && (blocked[a.id] ?? 0) < MAX_ATTACK_BLOCKS,
  );
}

function shownPath(target: AttackStopTarget, file: string, multi: boolean): string {
  return multi ? path.join(target.paths.root, file) : file;
}

const REGISTRY_FLAG = "__registry__";

/**
 * 登録簿を読む。読めないとき（壊れている）は、黙って通さず、セッションごとに1回だけ止めて知らせる（null を返す）。
 * 止めたあとは、記録（ログ）だけ残して通す
 */
function readOrNotice(target: AttackStopTarget, meta: SessionMeta, session: string, notices: string[]): AttackEntry[] | null {
  try {
    return readRegistry(target.paths).attacks;
  } catch (err) {
    logError(target, err);
    if ((meta.attackBlocked[REGISTRY_FLAG] ?? 0) < 1) {
      writeMeta(target.paths, session, { ...meta, attackBlocked: { ...meta.attackBlocked, [REGISTRY_FLAG]: 1 } });
      notices.push(t("hook.attackRegistryBroken", { file: ATTACK_REGISTRY_FILE }));
    }
    return null;
  }
}

/** 実証された未修正の攻撃で止める文。止めたと記録する（同じ攻撃につき MAX_ATTACK_BLOCKS 回まで） */
function unfixedBlock(targets: AttackStopTarget[], session: string): string | null {
  const lines: string[] = [];
  const notices: string[] = [];
  for (const target of targets) {
    if ((target.compiled.profile.attackMode ?? "auto") === "off") continue;
    const meta = readMeta(target.paths, session);
    if (meta.attackRounds >= ATTACK_LIMITS.maxRounds) continue;
    const attacks = readOrNotice(target, meta, session, notices);
    if (attacks === null) continue;
    const list = blockable(target, session, attacks);
    if (list.length === 0) continue;
    const attackBlocked = { ...meta.attackBlocked };
    for (const a of list) {
      attackBlocked[a.id] = (attackBlocked[a.id] ?? 0) + 1;
      lines.push(t("hook.attackUnfixedItem", { id: a.id, title: a.title, file: shownPath(target, a.targets[0] ?? a.testFile, targets.length > 1) }));
    }
    writeMeta(target.paths, session, { ...meta, attackBlocked, attackRounds: meta.attackRounds + 1 });
  }
  const parts = [...(lines.length ? [t("hook.attackUnfixed", { list: lines.join("\n") })] : []), ...notices];
  return parts.length ? parts.join("\n") : null;
}

/** このセッションの作業：攻撃の対象になるファイルに書いた行数の合計と、当たった重要領域 */
interface SessionWork {
  changed: number;
  areas: AreaCategory[];
}

/**
 * 作業したファイル（.torus/ は除く）のうち、重要領域（auto）か対応言語（enabled）に当たるものに書いた行数の合計。
 * 当たるファイルがなければ null。差分はセッションを始めたときの HEAD から見る（途中でコミットした変更も入れる）
 */
function sessionWork(target: AttackStopTarget, baseHead: string | null | undefined): SessionWork | null {
  const states = target.states.filter((s) => !s.file.startsWith(".torus/") && languageOf(s.file) !== null);
  if (states.length === 0) return null;
  const mode = target.compiled.profile.attackMode ?? "auto";
  const inGit = git(target.paths.root, ["rev-parse", "--is-inside-work-tree"]).status === 0;
  const newFiles = new Set(states.filter((s) => s.existedAtStart === false).map((s) => s.file));
  const ref = inGit ? (baseHead ?? "HEAD") : null;
  const hits = detectAreas(target.paths.root, ref, states.map((s) => s.file), { newFiles });
  const hot = mode === "enabled" ? new Set(states.map((s) => s.file)) : new Set(hits.map((h) => h.file));
  if (hot.size === 0) return null;
  const changed = states.filter((s) => hot.has(s.file)).reduce((sum, s) => sum + s.changedLines, 0);
  return { changed, areas: [...new Set(hits.map((h) => h.category))] };
}

/** 頼むプロジェクト1つ分：当たった重要領域、数えた作業の数、新しいコードの材料のコマンド */
interface DueAttack {
  target: AttackStopTarget;
  areas: AreaCategory[];
  count: number;
  command: string;
}

/**
 * この応答を作業として数え、attackEvery 回たまったプロジェクトを返す（前回の攻撃のあとの新しいコードだけを攻撃させる）。
 * 頼むと決めたプロジェクトは、窓を今の HEAD から始め直し、頼んだと記録する
 */
function dueAttacks(targets: AttackStopTarget[], session: string): DueAttack[] {
  const due: DueAttack[] = [];
  for (const target of targets) {
    if ((target.compiled.profile.attackMode ?? "auto") === "off") continue;
    const meta = readMeta(target.paths, session);
    if (meta.attackRounds >= ATTACK_LIMITS.maxRounds) continue;
    const work = sessionWork(target, meta.baseHead);
    if (work === null) continue;
    const window = countWork(target.paths, session, work.changed, meta.baseHead ?? null);
    if (window.count < (target.compiled.profile.attackEvery ?? ATTACK_EVERY.default)) continue;
    due.push({ target, areas: work.areas, count: window.count, command: materialCommand(window) });
    restartWindow(target.paths);
    writeMeta(target.paths, session, { ...meta, attackRequested: true, attackRounds: meta.attackRounds + 1 });
  }
  return due;
}

/** 攻撃役を頼む文。材料のコマンド（前回の攻撃からの差分）をプロジェクトごとに添える */
function requestText(targets: AttackStopTarget[], session: string): string | null {
  const due = dueAttacks(targets, session);
  if (due.length === 0) return null;
  const areas = [...new Set(due.flatMap((d) => d.areas))];
  const label = areas.length ? areas.map((a) => t(`attack.category.${a}`)).join(t("list.sep")) : t("attack.category.other");
  const text = t("hook.attackRequest", { areas: label, count: Math.max(...due.map((d) => d.count)) });
  const materials = due.map((d) =>
    targets.length <= 1
      ? t("hook.attackMaterial", { command: d.command })
      : t("hook.attackMaterialProject", { root: d.target.paths.root, command: d.command }),
  );
  return [text, ...materials].join("\n");
}

/**
 * 終了時の攻撃まわりの判断（設計 §7）。フックの中でテストは実行せず、登録簿の読み取りと、触ったファイルの走査だけをする。
 * unfixed：実証された未修正の攻撃で止める文。request：攻撃役の依頼の文（unfixedOnly のときは出さない）。
 * 失敗しても例外にせず null（セッションを壊さない）
 */
export function attackStop(
  targets: AttackStopTarget[],
  session: string,
  unfixedOnly = false,
  env: NodeJS.ProcessEnv = process.env,
): { unfixed: string | null; request: string | null } {
  const none = { unfixed: null, request: null };
  if (disabled(env)) return none;
  try {
    const unfixed = unfixedBlock(targets, session);
    if (unfixed || unfixedOnly) return { unfixed, request: null };
    return { unfixed: null, request: requestText(targets, session) };
  } catch (err) {
    for (const target of targets) logError(target, err);
    return none;
  }
}
