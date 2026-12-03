import fs from "node:fs";
import path from "node:path";
import { git } from "../git.ts";
import { t } from "../i18n.ts";
import { languageOf, type ProjectPaths } from "../paths.ts";
import type { Profile } from "../profile.ts";
import { readMeta, writeMeta, type FileState, type SessionMeta } from "../session.ts";
import { detectAreas } from "./areas.ts";
import { ATTACK_LIMITS, ATTACK_REGISTRY_FILE, MAX_ATTACK_BLOCKS } from "./limits.ts";
import { readRegistry } from "./registry.ts";
import type { AttackEntry, AreaCategory } from "./types.ts";

/** 終了時に見るプロジェクト1つ分（hooks.ts の StopTarget の、ここで使う部分だけ） */
export interface AttackStopTarget {
  paths: ProjectPaths;
  compiled: { profile: Pick<Profile, "attackMode"> };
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

/** 作業したファイル（.torus/ は除く）のうち、重要領域（auto）か対応言語（enabled）に当たるカテゴリ。当たらなければ null */
function requestAreas(target: AttackStopTarget): AreaCategory[] | null {
  const files = target.states.map((s) => s.file).filter((f) => !f.startsWith(".torus/") && languageOf(f) !== null);
  if (files.length === 0) return null;
  const mode = target.compiled.profile.attackMode ?? "auto";
  const inGit = git(target.paths.root, ["rev-parse", "--is-inside-work-tree"]).status === 0;
  const newFiles = new Set(target.states.filter((s) => s.existedAtStart === false).map((s) => s.file));
  const hits = detectAreas(target.paths.root, inGit ? "HEAD" : null, files, { newFiles });
  const areas = [...new Set(hits.map((h) => h.category))];
  if (mode === "enabled") return areas;
  return areas.length > 0 ? areas : null;
}

/** 攻撃役を頼む文。頼んだプロジェクトは、頼んだと記録する（セッションごと・プロジェクトごとに1回） */
function requestText(targets: AttackStopTarget[], session: string): string | null {
  const due: { target: AttackStopTarget; areas: AreaCategory[] }[] = [];
  for (const target of targets) {
    if ((target.compiled.profile.attackMode ?? "auto") === "off") continue;
    const meta = readMeta(target.paths, session);
    if (meta.attackRequested || meta.attackRounds >= ATTACK_LIMITS.maxRounds) continue;
    const areas = requestAreas(target);
    if (areas) due.push({ target, areas });
  }
  if (due.length === 0) return null;
  for (const { target } of due) {
    const meta = readMeta(target.paths, session);
    writeMeta(target.paths, session, { ...meta, attackRequested: true, attackRounds: meta.attackRounds + 1 });
  }
  const areas = [...new Set(due.flatMap((d) => d.areas))];
  const label = areas.length ? areas.map((a) => t(`attack.category.${a}`)).join(t("list.sep")) : t("attack.category.other");
  const text = t("hook.attackRequest", { areas: label });
  if (targets.length <= 1) return text;
  return `${text}\n${t("hook.attackProjects", { list: due.map((d) => d.target.paths.root).join(t("list.sep")) })}`;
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
