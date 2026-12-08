import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAstGrepConfig, type AstGrepRun, type BrokenRule } from "./astgrep.ts";
import { digestFolder, keyedName, loadCacheKey, readSignedFile, writeSignedFile } from "./cache.ts";
import { hashPackDir, loadPack, ruleIdKey, type Pack, type Principle, type Severity } from "./packs.ts";
import { readProfile, type Profile } from "./profile.ts";
import { astGrepIdentity, ensureOwnDir, type ProjectPaths } from "./paths.ts";

/**
 * コンパイル結果の形やルールの書き出し方を変えたら上げる（古いキャッシュを捨てるため）。
 * パックの確かめを足したときも上げる（キャッシュがあると compile を通らないので、古いキャッシュは新しい確かめを受けていない）。
 * 7：ast-grep の設定のフォルダの中身のハッシュと、読めずに外したルールを持つ
 * 8：ast-grep の設定の ruleDirs に、ルールのフォルダではなくファイルを1つずつ書く（フォルダを歩かせない）
 */
const COMPILER_VERSION = "8";
/** inputsHash の長さ（16 進の桁数） */
const INPUTS_HASH_LENGTH = 16;
/** 外したルールの知らせに並べる ID の数（多いときは残りを数で示す） */
const LISTED_RULE_IDS = 5;

export interface ActivePrinciple extends Principle {
  pack: string;
  packName: string;
  weight: number;
  /** 0 が最優先 */
  rank: number;
}

export interface ActiveRule {
  id: string;
  /** そのルールを持つパック（ast-grep はパックごとに別に動かす） */
  pack: string;
  principle: string;
  language: string;
  severity: Severity;
  message: string;
  note?: string;
  /** mandatory の原則の error は、直すまで先に進ませない */
  blocking: boolean;
  excludePaths: string[];
}

/** 逆向きの原則が両方有効な軸と、どちらを優先するか */
export interface AxisResolution {
  axis: string;
  preferred: "more" | "less";
  winners: string[];
  yielding: string[];
}

export interface CompiledPack {
  id: string;
  name: string;
  version: string;
  hash: string;
  weight: number;
  role: "primary" | "secondary";
}

export interface Compiled {
  compilerVersion: string;
  inputsHash: string;
  profile: Profile;
  packs: CompiledPack[];
  principles: ActivePrinciple[];
  skipped: { id: string; reason: string }[];
  axes: AxisResolution[];
  /** 有効なルール。ast-grep が読めないルールは外す（brokenRules） */
  rules: ActiveRule[];
  /** パックごとの ast-grep の設定（有効なルールのあるパックだけ） */
  astGrep: AstGrepRun[];
  /** ast-grep の設定を書き出したフォルダ（<cacheDir>/sg-<…>）。astGrep の設定は、すべてこの中にある */
  astGrepDir: string;
  /** astGrepDir/packs の中身のハッシュ。使う前に照合し、書き換えられていれば作り直す */
  astGrepDigest: string;
  /** ast-grep が読めずに外したルール（warnings で知らせ、その言語を検査するときは check が errors で知らせる） */
  brokenRules: BrokenRule[];
  warnings: string[];
}

/** 有効にする原則の候補（並べ替える前の、パックと並び順） */
type Candidate = { p: Principle; pack: Pack; weight: number; packIdx: number; idx: number };

const LEVEL_RANK = { mandatory: 0, default: 1, advisory: 2 } as const;

function vendoredPackDirs(paths: ProjectPaths): string[] {
  if (!fs.existsSync(paths.packsDir)) return [];
  return fs
    .readdirSync(paths.packsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(paths.packsDir, e.name))
    .sort();
}

/**
 * キャッシュの入力のハッシュ：版・設定・複製したパックの中身と、使う ast-grep（入れ替えたら、読めないルールを確かめ直す）
 */
export function inputsHash(paths: ProjectPaths): string {
  const hash = crypto.createHash("sha256").update(COMPILER_VERSION).update("\0").update(astGrepIdentity()).update("\0");
  hash.update(fs.existsSync(paths.profile) ? fs.readFileSync(paths.profile) : "").update("\0");
  for (const dir of vendoredPackDirs(paths)) hash.update(path.basename(dir)).update(hashPackDir(dir));
  return hash.digest("hex").slice(0, INPUTS_HASH_LENGTH);
}

function loadSelectedPacks(paths: ProjectPaths, profile: Profile): { pack: Pack; weight: number }[] {
  const selected = [{ pack: profile.primary, weight: 1 }, ...profile.secondary];
  const seen = new Set<string>();
  const loaded = selected.map(({ pack: id, weight }) => {
    if (seen.has(id)) throw new Error(`パック ${id} が重複して選ばれています`);
    seen.add(id);
    const dir = path.join(paths.packsDir, id);
    if (!fs.existsSync(path.join(dir, "pack.yaml"))) {
      throw new Error(`パック ${id} がプロジェクトにありません。torus style set で選び直してください`);
    }
    // リンクの先は、パックのハッシュ（inputsHash）にも lock.json の照合にも入らない
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`パック ${id} のフォルダがシンボリックリンクです（.torus/packs の中に複製してください）`);
    const pack = loadPack(dir);
    // lock.json は pack.yaml の id で記録するので、フォルダ名と違うと、読んだのとは別のフォルダを照合してしまう
    if (pack.id !== id) throw new Error(`パック ${id} の pack.yaml の id が ${pack.id} です（フォルダ名と同じにしてください）`);
    return { pack, weight };
  });
  assertUniqueRuleIds(loaded.map((s) => s.pack));
  return loaded;
}

/**
 * ルール ID はパックをまたいで重ならないようにする。ast-grep の設定はルール ID ごとに1つなので、重なると
 * 後に読んだパックのルールが前のパックのルールを置き換える（副スタイルが中核の必須ルールを無効にできてしまう）。
 * 大文字小文字だけの違いも重なりとみなす（ruleIdKey）
 */
function assertUniqueRuleIds(packs: Pack[]): void {
  const owner = new Map<string, { pack: string; id: string }>();
  for (const pack of packs) {
    for (const rule of pack.rules) {
      const other = owner.get(ruleIdKey(rule.id));
      if (other !== undefined) {
        const caseNote = other.id === rule.id ? "" : `（${other.id} と大文字小文字だけが違います）`;
        throw new Error(`ルール ${rule.id} が ${other.pack} と ${pack.id} の両方にあります${caseNote}`);
      }
      owner.set(ruleIdKey(rule.id), { pack: pack.id, id: rule.id });
    }
  }
}

function resolveAxes(principles: ActivePrinciple[]): AxisResolution[] {
  const byAxis = new Map<string, { id: string; direction: "more" | "less"; rank: number }[]>();
  for (const p of principles) {
    for (const t of p.tensions ?? []) {
      const list = byAxis.get(t.axis) ?? [];
      list.push({ id: p.id, direction: t.direction, rank: p.rank });
      byAxis.set(t.axis, list);
    }
  }
  const out: AxisResolution[] = [];
  for (const [axis, list] of byAxis) {
    if (new Set(list.map((x) => x.direction)).size < 2) continue;
    list.sort((a, b) => a.rank - b.rank);
    const preferred = list[0].direction;
    out.push({
      axis,
      preferred,
      winners: list.filter((x) => x.direction === preferred).map((x) => x.id),
      yielding: list.filter((x) => x.direction !== preferred).map((x) => x.id),
    });
  }
  return out.sort((a, b) => a.axis.localeCompare(b.axis));
}

/** 有効な原則が参照する静的ルール（prototype では info のルールを外す） */
function activeRules(candidates: Candidate[], phase: Profile["phase"]): ActiveRule[] {
  const rules: ActiveRule[] = [];
  for (const c of candidates) {
    for (const ruleId of c.p.checks.static ?? []) {
      const doc = c.pack.rules.find((x) => x.id === ruleId)!;
      if (phase === "prototype" && doc.severity === "info") continue;
      rules.push({
        id: doc.id,
        pack: c.pack.id,
        principle: c.p.id,
        language: doc.language,
        severity: doc.severity,
        message: doc.message,
        note: doc.note,
        blocking: c.p.level === "mandatory" && doc.severity === "error",
        excludePaths: c.pack.exclude_paths,
      });
    }
  }
  return rules;
}

/**
 * overrides.paths から必須の原則を除く。必須は overrides.disable と同じく、パスごとにも無効にできない
 * （書かれていたものは warnings で知らせる）
 */
function pathOverridesWithoutMandatory(
  overrides: Profile["overrides"]["paths"],
  mandatory: ReadonlySet<string>,
  warnings: string[],
): Profile["overrides"]["paths"] {
  const kept: Profile["overrides"]["paths"] = {};
  for (const [glob, { disable }] of Object.entries(overrides)) {
    for (const id of disable.filter((d) => mandatory.has(d))) {
      warnings.push(`overrides.paths の ${glob} にある ${id} は必須（mandatory）のため無効にできません。overrides.paths から外してください`);
    }
    kept[glob] = { disable: disable.filter((d) => !mandatory.has(d)) };
  }
  return kept;
}

/** 外したルールの知らせ（パックと理由ごとにまとめる） */
function brokenRuleWarnings(broken: BrokenRule[]): string[] {
  const groups = new Map<string, { pack: string; reason: string; ids: string[] }>();
  for (const b of broken) {
    const group = groups.get(`${b.pack}\0${b.reason}`) ?? { pack: b.pack, reason: b.reason, ids: [] };
    group.ids.push(b.id);
    groups.set(`${b.pack}\0${b.reason}`, group);
  }
  return [...groups.values()].map(({ pack, reason, ids }) => {
    const rest = ids.length > LISTED_RULE_IDS ? ` ほか ${ids.length - LISTED_RULE_IDS} 本` : "";
    return `パック ${pack} のルール ${ids.slice(0, LISTED_RULE_IDS).join("、")}${rest} を外しました（${reason}）。パックのルールを直してください`;
  });
}

/** 設定と複製したパックから、有効な原則・ルール・ast-grep の設定をまとめ、キャッシュに書く */
export function compile(paths: ProjectPaths): Compiled {
  const profile = readProfile(paths.profile);
  const selected = loadSelectedPacks(paths, profile);
  const warnings: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const disabled = new Set(profile.overrides.disable);
  const seen = new Map<string, string>();
  const candidates: Candidate[] = [];

  selected.forEach(({ pack, weight }, packIdx) => {
    pack.principles.forEach((p, idx) => {
      if (seen.has(p.id)) throw new Error(`原則 ${p.id} が ${seen.get(p.id)} と ${pack.id} の両方にあります`);
      seen.set(p.id, pack.id);
      if (profile.phase === "prototype" && p.level === "advisory") {
        skipped.push({ id: p.id, reason: "prototype 段階のため（advisory）" });
        return;
      }
      if (disabled.has(p.id)) {
        if (p.level === "mandatory") {
          warnings.push(`${p.id} は必須（mandatory）のため無効にできません。overrides.disable から外してください`);
        } else {
          skipped.push({ id: p.id, reason: "overrides.disable で無効" });
          return;
        }
      }
      candidates.push({ p, pack, weight, packIdx, idx });
    });
  });
  for (const id of disabled) {
    if (!seen.has(id)) warnings.push(`overrides.disable の ${id} は、選んだパックにありません`);
  }
  const mandatory = new Set(candidates.filter((c) => c.p.level === "mandatory").map((c) => c.p.id));
  const effective: Profile = {
    ...profile,
    overrides: { ...profile.overrides, paths: pathOverridesWithoutMandatory(profile.overrides.paths, mandatory, warnings) },
  };

  candidates.sort(
    (a, b) =>
      LEVEL_RANK[a.p.level] - LEVEL_RANK[b.p.level] ||
      b.weight - a.weight ||
      a.packIdx - b.packIdx ||
      a.idx - b.idx,
  );
  const principles: ActivePrinciple[] = candidates.map((c, rank) => ({
    ...c.p,
    pack: c.pack.id,
    packName: c.pack.name,
    weight: c.weight,
    rank,
  }));

  const rules = activeRules(candidates, profile.phase);
  const hash = inputsHash(paths);
  const key = loadCacheKey(os.homedir());
  if (key === null) {
    warnings.push("キャッシュの鍵（~/.torus-code/cache-key）を置けないため、キャッシュを使わずに毎回作り直しています（検査が遅くなります）。ホームのフォルダに書き込めるか確かめてください");
  }
  // キャッシュのフォルダがファイルやリンクに替わっていても（持ち込まれた・壊れた）、作り直して書けるようにする
  ensureOwnDir(paths.torusDir, "cache");
  const setup = writeAstGrepConfig(paths.cacheDir, { tag: keyedName(hash, key), key }, selected.map((s) => s.pack), rules);
  // ast-grep が読めないルールは、そのルールだけを外す（同じパックのほかのルールも、ほかのパックの検査も続ける）
  warnings.push(...brokenRuleWarnings(setup.brokenRules));
  const broken = new Set(setup.brokenRules.map((b) => `${b.pack}/${b.id}`));
  const compiled: Compiled = {
    compilerVersion: COMPILER_VERSION,
    inputsHash: hash,
    // 検査（checker.ts）は、必須を除いたこちらの overrides.paths を使う
    profile: effective,
    packs: selected.map(({ pack, weight }, i) => ({
      id: pack.id,
      name: pack.name,
      version: pack.version,
      hash: hashPackDir(pack.dir),
      weight,
      role: i === 0 ? "primary" : "secondary",
    })),
    principles,
    skipped,
    axes: resolveAxes(principles),
    rules: rules.filter((r) => !broken.has(`${r.pack}/${r.id}`)),
    astGrep: setup.runs,
    astGrepDir: setup.dir,
    astGrepDigest: setup.digest,
    brokenRules: setup.brokenRules,
    warnings,
  };
  writeSignedFile(path.join(paths.cacheDir, "compiled.json"), JSON.stringify(compiled, null, 2), key);
  return compiled;
}

/**
 * キャッシュが最新ならそれを使い、設定やパックが変わっていれば作り直す。キャッシュは手元の鍵の印が合うときだけ使う
 * （PR などで持ち込まれた・書き換えられた compiled.json は、compile の確かめを通らずに使われてしまうため）
 */
export function loadCompiled(paths: ProjectPaths): Compiled {
  const key = loadCacheKey(os.homedir());
  const text = key === null ? null : readSignedFile(path.join(paths.cacheDir, "compiled.json"), key);
  return (text === null ? null : currentCache(text, paths)) ?? compile(paths);
}

/**
 * 印の合ったキャッシュを、使えるなら返す。今の版・今の設定とパックから作ったもので、ast-grep の設定のフォルダが今の
 * キャッシュの中にあり（プロジェクトを移すと、古い場所を指したままになる）、その中身が書き出したときのまま
 * （ハッシュが合う）のとき。形が違う（別の版が書いた）・フォルダを読めないなど、確かめられないときは null（作り直す）
 */
function currentCache(text: string, paths: ProjectPaths): Compiled | null {
  try {
    const cached = JSON.parse(text) as Compiled;
    if (cached.compilerVersion !== COMPILER_VERSION || cached.inputsHash !== inputsHash(paths)) return null;
    if (fs.realpathSync(path.dirname(cached.astGrepDir)) !== fs.realpathSync(paths.cacheDir)) return null;
    return digestFolder(path.join(cached.astGrepDir, "packs")) === cached.astGrepDigest ? cached : null;
  } catch {
    return null;
  }
}
