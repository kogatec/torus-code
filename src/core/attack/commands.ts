import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { t } from "../i18n.ts";
import { languageOf, relativeToRoot, type Language, type ProjectPaths } from "../paths.ts";
import type { Profile } from "../profile.ts";
import { ATTACK_LIMITS, ATTACK_TEST_DIR, TEST_NAME_PATTERNS } from "./limits.ts";
import { lintAttackSource } from "./lint.ts";
import { changedFiles, collectMaterial, renderMaterial } from "./material.ts";
import { activeCount, readRegistry, transition, writeRegistry } from "./registry.ts";
import { exitCodeOf, overallOutcome, renderRunJson, renderRunReport, renderStatus, type RunItem } from "./report.ts";
import { RUNNERS, checkRunEnvironment, refusalFor, runAttack } from "./runner.ts";
import { ATTACK_CATEGORIES, type AttackCategory, type AttackEntry } from "./types.ts";

/** 終了コード（設計 §5） */
export const EXIT = { ok: 0, demonstrated: 1, usage: 2, refused: 3, inconclusive: 4 } as const;

const MS_PER_SEC = 1000;

const out = (text: string): void => void process.stdout.write(`${text}\n`);
const err = (text: string): void => void process.stderr.write(`${text}\n`);

/** CLI から渡る引数（cli.ts の parse の結果のうち、attack が使うもの） */
export interface AttackArgs {
  changed?: boolean;
  diff?: string;
  json?: boolean;
  id?: string[];
  file?: string;
  title?: string;
  category?: string;
  target?: string[];
  scenario?: string;
  fix?: string;
  "expect-defended"?: boolean;
  /** 登録済みの攻撃のテストを作り直して登録し直す（ID） */
  replace?: string;
  reason?: string;
  positionals: string[];
}

/** TORUS_ATTACK_DISABLE=1 のときは、何もせず注意の1行だけを出す */
function disabledNotice(): boolean {
  if (process.env.TORUS_ATTACK_DISABLE !== "1") return false;
  out(t("cli.attack.disabled"));
  return true;
}

/** 材料を出す（`torus attack [--changed] [--diff <ref>] [--json]`） */
export function attackMaterial(paths: ProjectPaths, profile: Profile, args: AttackArgs): number {
  if (disabledNotice()) return EXIT.ok;
  const material = collectMaterial(paths, profile, args.diff ?? "HEAD");
  if (args.json) {
    out(JSON.stringify(material, null, 2));
    return EXIT.ok;
  }
  if (material.files.length === 0) {
    out(t("cli.attack.noFiles"));
    return EXIT.ok;
  }
  out(renderMaterial(material));
  return EXIT.ok;
}

const pad = (n: number): string => String(n).padStart(4, "0");

/** 登録の前の検査。置き場所の中の本物のファイルで、名前が決まりどおりで、対応言語のものだけ通す。理由を返す（通れば null と、解決したパス） */
function locateTestFile(paths: ProjectPaths, file: string): { abs: string; language: Language } | { refusal: string } {
  const language = languageOf(file);
  if (language && RUNNERS[language] === null) return { refusal: t("attack.reason.runner-unsupported") };
  const fromCwd = path.resolve(process.cwd(), file);
  const abs = fs.existsSync(fromCwd) ? fromCwd : path.resolve(paths.root, file);
  const bad = { refusal: t("attack.err.testPath", { file }) };
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) return bad;
    const real = fs.realpathSync(abs);
    const base = path.basename(real);
    const named = TEST_NAME_PATTERNS.js.test(base) || TEST_NAME_PATTERNS.py.test(base);
    if (path.dirname(real) !== fs.realpathSync(path.resolve(paths.root, ATTACK_TEST_DIR)) || !named || !language) return bad;
    return { abs: real, language };
  } catch {
    return bad;
  }
}

function newTestName(id: string, base: string): string {
  const py = TEST_NAME_PATTERNS.py.exec(base);
  if (py) return `${id}_${base.replace(/_test\.py$/, "")}_test.py`;
  return `${id}-${base}`;
}

function validRecordArgs(paths: ProjectPaths, args: AttackArgs): { targets: string[]; category: AttackCategory } | null {
  const targets = (args.target ?? []).map((x) => relativeToRoot(paths.root, x));
  const required = [args.file, args.title, args.scenario, args.fix, args.category];
  if (required.some((v) => !v) || targets.length === 0 || targets.includes(null)) return null;
  if (!ATTACK_CATEGORIES.includes(args.category as AttackCategory)) return null;
  return { targets: targets as string[], category: args.category as AttackCategory };
}

/** 未実行（まだ一度も走らせていない）の攻撃の数。1回の登録の上限（maxTestsPerRound）はこれで数える */
function pendingCount(attacks: AttackEntry[]): number {
  return attacks.filter((a) => a.lastRun === null && a.status !== "waived").length;
}

/** 登録できるテスト：確かめた引数と、置き場所の中の本物のファイル */
interface RecordableTest {
  valid: { targets: string[]; category: AttackCategory };
  abs: string;
  language: Language;
}

/** 登録する前の確かめ（引数・テストのファイルの置き場所と名前・中身の検査）。通らなければ終了コードを返す */
function recordableTest(paths: ProjectPaths, args: AttackArgs): RecordableTest | number {
  const valid = validRecordArgs(paths, args);
  if (!valid) {
    err(t("cli.attack.usage"));
    return EXIT.usage;
  }
  const found = locateTestFile(paths, args.file as string);
  if ("refusal" in found) {
    err(t("cli.attack.rejected", { reason: found.refusal }));
    return EXIT.refused;
  }
  const issues = lintAttackSource(fs.readFileSync(found.abs, "utf8"));
  if (issues.length > 0) {
    err(t("cli.attack.rejected", { reason: issues.map((i) => i.message).join(" / ") }));
    return EXIT.refused;
  }
  return { valid, abs: found.abs, language: found.language };
}

type Registry = ReturnType<typeof readRegistry>;

/** 置き換える攻撃（--replace）を探し、登録の上限を確かめる。登録できなければ終了コードを返す */
function replacementOrLimit(registry: Registry, args: AttackArgs): { replacing: AttackEntry | undefined } | number {
  const replacing = args.replace ? registry.attacks.find((x) => x.id === args.replace) : undefined;
  if (args.replace && !replacing) {
    err(t("cli.attack.err.id", { id: args.replace }));
    return EXIT.usage;
  }
  const atLimit = pendingCount(registry.attacks) >= ATTACK_LIMITS.maxTestsPerRound || activeCount(registry) >= ATTACK_LIMITS.maxActive;
  if (!replacing && atLimit) {
    err(t("cli.attack.limit", { perRound: ATTACK_LIMITS.maxTestsPerRound, active: ATTACK_LIMITS.maxActive }));
    return EXIT.refused;
  }
  return { replacing };
}

/**
 * 登録したときの状態。置き換えのとき、人が受け入れた（waived の）攻撃は受け入れのまま（人の決定を AI の置き換えで消さない）、
 * 実証済みで未修正の攻撃は実証済みのまま（通るだけのテストへの差し替えで、実証された穴を消せないように）
 */
function initialStatus(args: AttackArgs, replacing: AttackEntry | undefined): AttackEntry["status"] {
  if (replacing?.status === "waived") return "waived";
  if (replacing?.status === "demonstrated") return "demonstrated";
  return args["expect-defended"] === true ? "fixed" : "registered";
}

/**
 * 登録簿の1件を作る。置き換えのときは、作成日時・「実証されたことがある」・人が決めた受け入れ（waived）を引き継ぐ
 * （受け入れは人の決定なので、AI の置き換えで消さない）
 */
function newEntry(test: RecordableTest, args: AttackArgs, where: { id: string; testFile: string; sha: string; replacing?: AttackEntry }): AttackEntry {
  const { replacing } = where;
  const demonstratedBefore =
    replacing !== undefined && (replacing.wasDemonstrated || replacing.status === "demonstrated" || replacing.status === "fixed");
  const accepted = replacing?.status === "waived" ? replacing.waived : null;
  return {
    id: where.id,
    title: args.title as string,
    category: test.valid.category,
    language: test.language,
    testFile: where.testFile,
    targets: test.valid.targets,
    scenario: args.scenario as string,
    fix: args.fix as string,
    status: initialStatus(args, replacing),
    // 実証済みのまま置き換えるときは、止めた回数の上限を数え直させない
    rounds: replacing?.status === "demonstrated" ? replacing.rounds : 0,
    regressed: false,
    ...(demonstratedBefore ? { wasDemonstrated: true } : {}),
    // 新しいテストが一度破れるまでは、防御されても fixed にしない
    ...(replacing?.status === "demonstrated" ? { unprovenReplacement: true } : {}),
    testSha256: where.sha,
    createdAt: replacing ? replacing.createdAt : new Date().toISOString(),
    lastRun: null,
    waived: accepted,
  };
}

/** 同じ ID の項目を entry に置き換えた一覧 */
function withReplaced(attacks: AttackEntry[], entry: AttackEntry): AttackEntry[] {
  return attacks.map((x) => (x.id === entry.id ? entry : x));
}

/** 攻撃テストを登録する（`torus attack record ...`）。ID を採番し、ファイルを改名して、登録簿に足す */
export function attackRecord(paths: ProjectPaths, args: AttackArgs): number {
  if (disabledNotice()) return EXIT.ok;
  const test = recordableTest(paths, args);
  if (typeof test === "number") return test;
  const registry = readRegistry(paths);
  const slot = replacementOrLimit(registry, args);
  if (typeof slot === "number") return slot;
  const { replacing } = slot;
  const id = replacing ? replacing.id : `ATK-${pad(registry.nextId)}`;
  const renamed = path.join(path.dirname(test.abs), newTestName(id, path.basename(test.abs).replace(/^ATK-\d+[-_]/, "")));
  const sha = crypto.createHash("sha256").update(fs.readFileSync(test.abs)).digest("hex");
  fs.renameSync(test.abs, renamed);
  const testFile = path.relative(fs.realpathSync(paths.root), renamed).split(path.sep).join("/");
  const entry = newEntry(test, args, { id, testFile, sha, replacing });
  const attacks = replacing ? withReplaced(registry.attacks, entry) : [...registry.attacks, entry];
  try {
    writeRegistry(paths, { ...registry, nextId: replacing ? registry.nextId : registry.nextId + 1, attacks });
  } catch (e) {
    // 登録簿を書けなければ、テストのファイルの名前を元に戻す（登録していないのに名前だけ変わらないように）
    fs.renameSync(renamed, test.abs);
    throw e;
  }
  if (replacing && replacing.testFile !== testFile) fs.rmSync(path.join(paths.root, replacing.testFile), { force: true });
  out(t("cli.attack.recorded", { id, file: testFile }));
  return EXIT.ok;
}

/** 実行する攻撃を選ぶ（--id、--changed なら targets が変更ファイルと重なるもの、なければ waived 以外の全件）。ID が見つからなければ文を返す */
function selectAttacks(paths: ProjectPaths, attacks: AttackEntry[], args: AttackArgs): AttackEntry[] | string {
  const live = attacks.filter((a) => a.status !== "waived");
  if (args.id && args.id.length > 0) {
    const missing = args.id.find((id) => !attacks.some((a) => a.id === id));
    if (missing) return t("cli.attack.err.id", { id: missing });
    return live.filter((a) => args.id?.includes(a.id));
  }
  if (!args.changed) return live;
  const changed = new Set(changedFiles(paths, args.diff ?? "HEAD").files);
  return live.filter((a) => a.targets.some((x) => changed.has(x)));
}

function writeLog(paths: ProjectPaths, id: string, output: string): void {
  try {
    const dir = path.join(paths.cacheDir, "attack");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.log`), output);
  } catch {
    // ログを書けなくても、判定は変えない
  }
}

/** 攻撃を実行して判定し、登録簿を進めて報告する（`torus attack run`） */
export async function attackRun(paths: ProjectPaths, args: AttackArgs): Promise<number> {
  if (disabledNotice()) return EXIT.ok;
  const blocked = checkRunEnvironment(process.env);
  if (blocked) {
    err(t("cli.attack.refused", { reason: t(blocked === "prod" ? "cli.attack.prod" : "cli.attack.nested") }));
    return EXIT.refused;
  }
  const registry = readRegistry(paths);
  const chosen = selectAttacks(paths, registry.attacks, args);
  if (typeof chosen === "string") {
    err(chosen);
    return EXIT.usage;
  }
  const started = Date.now();
  const items: RunItem[] = [];
  let refused = false;
  let attacks = registry.attacks;
  for (const entry of chosen) {
    const refusal = refusalFor(paths, entry);
    if (refusal) {
      refused = true;
      err(t("cli.attack.rejected", { reason: `${entry.id}: ${refusal}` }));
      continue;
    }
    if (Date.now() - started > ATTACK_LIMITS.totalTimeoutSec * MS_PER_SEC) {
      // 全体の制限時間を超えて飛ばしたものは、状態を変えない（報告にだけ出す）
      items.push({ entry, outcome: "inconclusive", reason: "budget", ms: 0 });
      continue;
    }
    const run = await runAttack(entry, paths);
    writeLog(paths, entry.id, run.output);
    const next = transition(entry, { outcome: run.outcome, reason: run.reason, ms: run.ms, at: new Date().toISOString() });
    attacks = attacks.map((a) => (a.id === entry.id ? next : a));
    writeRegistry(paths, { ...registry, attacks });
    items.push({ entry: next, outcome: run.outcome, reason: next.lastRun?.reason ?? run.reason, ms: run.ms });
  }
  out(args.json ? renderRunJson(items) : renderRunReport(items));
  return refused ? EXIT.refused : exitCodeOf(overallOutcome(items));
}

/** 登録簿の一覧（`torus attack status [--json]`） */
export function attackStatus(paths: ProjectPaths, args: AttackArgs): number {
  if (disabledNotice()) return EXIT.ok;
  const registry = readRegistry(paths);
  out(args.json ? JSON.stringify({ version: 1, attacks: registry.attacks }, null, 2) : renderStatus(registry.attacks));
  return EXIT.ok;
}

/** 人が「受け入れる」と決めた攻撃に印を付ける（`torus attack waive <id> --reason <text>`）。AI は使わない */
export function attackWaive(paths: ProjectPaths, args: AttackArgs): number {
  if (disabledNotice()) return EXIT.ok;
  const id = args.positionals[0];
  const reason = args.reason?.trim();
  if (!reason) {
    err(t("cli.attack.err.reason"));
    return EXIT.usage;
  }
  const registry = readRegistry(paths);
  const target = registry.attacks.find((a) => a.id === id);
  if (!id || !target) {
    err(t("cli.attack.err.id", { id: id ?? "" }));
    return EXIT.usage;
  }
  const waived: AttackEntry = { ...target, status: "waived", waived: { reason, at: new Date().toISOString() } };
  writeRegistry(paths, { ...registry, attacks: registry.attacks.map((a) => (a.id === id ? waived : a)) });
  out(t("cli.attack.waived", { id }));
  return EXIT.ok;
}
