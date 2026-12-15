import fs from "node:fs";
import path from "node:path";
import { t } from "../i18n.ts";
import { writeFileAtomic, type ProjectPaths } from "../paths.ts";
import { ATTACK_REGISTRY_FILE } from "./limits.ts";
import { ATTACK_CATEGORIES, type AttackEntry, type AttackStatus, type InconclusiveReason, type Registry, type RunOutcome } from "./types.ts";

const STATUSES: readonly AttackStatus[] = ["registered", "demonstrated", "fixed", "inconclusive", "waived"];

export function registryFile(paths: ProjectPaths): string {
  return path.join(paths.root, ATTACK_REGISTRY_FILE);
}

function isEntry(value: unknown): value is AttackEntry {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const text = typeof v.id === "string" && typeof v.title === "string" && typeof v.testFile === "string";
  const kinds = ATTACK_CATEGORIES.includes(v.category as never) && STATUSES.includes(v.status as never);
  return text && kinds && Array.isArray(v.targets);
}

/** 登録簿を読む。なければ空。壊れていれば例外（呼び出し側が、フックは null、CLI は終了コード 2 に倒す） */
export function readRegistry(paths: ProjectPaths): Registry {
  const file = registryFile(paths);
  if (!fs.existsSync(file)) return { version: 1, nextId: 1, attacks: [] };
  let raw: { attacks?: unknown; nextId?: unknown };
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(t("attack.err.registry", { file: ATTACK_REGISTRY_FILE }));
  }
  if (!raw || !Array.isArray(raw.attacks) || !raw.attacks.every(isEntry)) {
    throw new Error(t("attack.err.registry", { file: ATTACK_REGISTRY_FILE }));
  }
  const attacks: AttackEntry[] = (raw.attacks as AttackEntry[]).map((a) => ({
    ...a,
    scenario: a.scenario ?? "",
    fix: a.fix ?? "",
    rounds: Number.isInteger(a.rounds) ? a.rounds : 0,
    regressed: a.regressed === true,
    lastRun: a.lastRun ?? null,
    waived: a.waived ?? null,
  }));
  const highest = Math.max(0, ...attacks.map((a) => Number(a.id.replace(/\D/g, "")) || 0));
  const nextId = typeof raw.nextId === "number" && Number.isInteger(raw.nextId) ? raw.nextId : highest + 1;
  return { version: 1, nextId, attacks };
}

/** 差分を見やすくするため、キーの並びを固定して書く */
function ordered(a: AttackEntry): Record<string, unknown> {
  return {
    id: a.id,
    title: a.title,
    category: a.category,
    language: a.language,
    testFile: a.testFile,
    targets: a.targets,
    scenario: a.scenario,
    fix: a.fix,
    status: a.status,
    rounds: a.rounds,
    regressed: a.regressed,
    ...(a.wasDemonstrated ? { wasDemonstrated: true } : {}),
    ...(a.unprovenReplacement ? { unprovenReplacement: true } : {}),
    ...(a.testSha256 ? { testSha256: a.testSha256 } : {}),
    createdAt: a.createdAt,
    lastRun: a.lastRun && { at: a.lastRun.at, outcome: a.lastRun.outcome, reason: a.lastRun.reason, ms: a.lastRun.ms },
    waived: a.waived && { reason: a.waived.reason, at: a.waived.at },
  };
}

export function writeRegistry(paths: ProjectPaths, registry: Registry): void {
  const body = { version: 1, nextId: registry.nextId, attacks: registry.attacks.map(ordered) };
  writeFileAtomic(registryFile(paths), JSON.stringify(body, null, 2) + "\n");
}

/** 有効な（waived でない）攻撃の数 */
export function activeCount(registry: Registry): number {
  return registry.attacks.filter((a) => a.status !== "waived").length;
}

export interface TransitionInput {
  outcome: RunOutcome;
  reason: InconclusiveReason | null;
  ms: number;
  at: string;
}

/**
 * 実行の結果で状態を進める（設計 §8.3 の表）。waived は実行しても変えない。
 * 方針：判定できないときは通さない。一度実証された攻撃（demonstrated）は、再実行が判定不能でも demonstrated のまま
 * （理由は lastRun に残す）。fixed に進めるのは defended の判定だけ
 */
export function transition(entry: AttackEntry, run: TransitionInput): AttackEntry {
  const lastRun = { at: run.at, outcome: run.outcome, reason: run.reason, ms: run.ms };
  const next: AttackEntry = { ...entry, lastRun };
  const was = entry.status;
  if (was === "waived") return next;
  const known = was === "demonstrated" || was === "fixed" || entry.wasDemonstrated === true;

  if (run.outcome === "exploited") {
    // 置き換えたテストも破れた：同じ穴を確かめていると分かったので、以後は防御で fixed に進めてよい
    if (was === "demonstrated") return { ...next, rounds: entry.rounds + 1, unprovenReplacement: undefined };
    // 実証のあと判定できなかった攻撃は、数え直さない。修正済みだった攻撃が破られたら回帰
    const rounds = was === "inconclusive" ? entry.rounds : 0;
    return { ...next, status: "demonstrated", rounds, regressed: was === "fixed" || entry.regressed, wasDemonstrated: undefined, unprovenReplacement: undefined };
  }
  if (run.outcome === "defended") {
    // 置き換えたテストが一度も破れていないなら、本当に同じ穴を確かめているか分からないので、状態を変えない
    if (entry.unprovenReplacement) return { ...next, lastRun: { ...lastRun, reason: "replaced-never-failed" } };
    if (known) return { ...next, status: "fixed", wasDemonstrated: undefined };
    // 一度も失敗を見ていない攻撃は、本当に効くか分からない
    return { ...next, status: "inconclusive", lastRun: { ...lastRun, reason: "never-failed" } };
  }
  if (was === "demonstrated") return next;
  // 判定できなかった。直前が修正済みなら、次に防御されたとき fixed に戻せるよう覚えておく
  return { ...next, status: "inconclusive", wasDemonstrated: known ? true : undefined };
}
