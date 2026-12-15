import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { currentLang, t } from "./i18n.ts";
import { hashPackDir, loadPack, type Pack, type Principle, type Severity } from "./packs.ts";
import { readProfile, type Profile } from "./profile.ts";
import { writeFileAtomic, type Language, type ProjectPaths } from "./paths.ts";

/** コンパイル結果の形やルールの書き出し方を変えたら上げる（古いキャッシュを捨てるため） */
const COMPILER_VERSION = "4";

/** ファイルの言語ごとに当てるルールの言語（TypeScript のルールは Tsx 用にも複製し、.tsx と JavaScript が使う） */
const RULE_LANGUAGES: Record<Language, string[]> = {
  typescript: ["TypeScript", "Tsx"],
  javascript: ["Tsx"],
  python: ["Python"],
  rust: ["Rust"],
  go: ["Go"],
  java: ["Java"],
};

/**
 * JavaScript（JSX を含む）は Tsx として読み、TypeScript のルールを当てる。Tsx の構文解析は JavaScript の構文を
 * すべて読めるので、JavaScript 用のルールを別に持たずに済む。パックが javascript を宣言しているときだけ有効にする
 * （プロジェクトに複製した古い版のパックでは、プラグインを更新しても .js を検査しない）
 */
const JAVASCRIPT_GLOBS = ["*.js", "*.mjs", "*.cjs", "*.jsx"];

export interface ActivePrinciple extends Principle {
  pack: string;
  packName: string;
  weight: number;
  /** 0 が最優先 */
  rank: number;
}

export interface ActiveRule {
  id: string;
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
  rules: ActiveRule[];
  /** すべてのルールを当てる ast-grep の設定（ディレクトリや複数の言語をまとめて検査するとき） */
  sgconfig: string;
  /** ファイルの言語ごとの設定。その言語のルールだけを読み込むので速い。ルールのない言語は含まない */
  sgconfigs: Partial<Record<Language, string>>;
  warnings: string[];
}

const LEVEL_RANK = { mandatory: 0, default: 1, advisory: 2 } as const;

function vendoredPackDirs(paths: ProjectPaths): string[] {
  if (!fs.existsSync(paths.packsDir)) return [];
  return fs
    .readdirSync(paths.packsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(paths.packsDir, e.name))
    .sort();
}

/** 言語を含まない入力のハッシュ */
function baseHash(paths: ProjectPaths): string {
  const h = crypto.createHash("sha256").update(COMPILER_VERSION).update("\0");
  h.update(fs.existsSync(paths.profile) ? fs.readFileSync(paths.profile) : "").update("\0");
  for (const dir of vendoredPackDirs(paths)) h.update(path.basename(dir)).update(hashPackDir(dir));
  return h.digest("hex").slice(0, 16);
}

/**
 * コンパイル結果と ast-grep の設定（どちらも指摘の文言を含む）のキャッシュの鍵。
 * 表示する言語が変わると別のものになる
 */
export function inputsHash(paths: ProjectPaths): string {
  return crypto.createHash("sha256").update(baseHash(paths)).update("\0").update(currentLang()).digest("hex").slice(0, 16);
}

function loadSelectedPacks(paths: ProjectPaths, profile: Profile): SelectedPack[] {
  const selected = [{ pack: profile.primary, weight: 1 }, ...profile.secondary];
  const seen = new Set<string>();
  return selected.map(({ pack: id, weight }) => {
    if (seen.has(id)) throw new Error(t("resolve.err.dupPack", { id }));
    seen.add(id);
    const dir = path.join(paths.packsDir, id);
    if (!fs.existsSync(path.join(dir, "pack.yaml"))) {
      throw new Error(t("resolve.err.noPack", { id }));
    }
    return { pack: loadPack(dir), weight };
  });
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

type AstGrepConfigs = Pick<Compiled, "sgconfig" | "sgconfigs">;

/**
 * ast-grep のルールと設定を書き出す。ルールは言語ごとのディレクトリに分け、全体の設定のほかに、
 * ファイルの言語ごとの設定も作る。TypeScript のルールは Tsx 用にも複製する（.tsx と JavaScript が使う）
 */
function writeAstGrepConfig(paths: ProjectPaths, hash: string, packs: Pack[], rules: ActiveRule[]): AstGrepConfigs {
  const dir = path.join(paths.cacheDir, `sg-${hash}`);
  const javascript = packs.some((p) => p.languages.includes("javascript"));
  const present = new Set(rules.flatMap((r) => (r.language === "TypeScript" ? ["TypeScript", "Tsx"] : [r.language])));
  const ruleDirsFor = (lang: Language) => RULE_LANGUAGES[lang].filter((l) => present.has(l)).map((l) => `rules/${l}`);
  const fileLanguages = (Object.keys(RULE_LANGUAGES) as Language[]).filter(
    (lang) => ruleDirsFor(lang).length > 0 && (lang !== "javascript" || javascript),
  );
  const result: AstGrepConfigs = {
    sgconfig: path.join(dir, "sgconfig.yml"),
    sgconfigs: Object.fromEntries(fileLanguages.map((lang) => [lang, path.join(dir, `sgconfig-${lang}.yml`)])),
  };
  if (fs.existsSync(result.sgconfig)) return result;
  const tmp = `${dir}.${process.pid}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, "rules"), { recursive: true });
  const configs = new Map(packs.flatMap((p) => p.rules.map((r) => [r.id, r.config] as const)));
  const writeRule = (language: string, id: string, config: Record<string, unknown>) => {
    fs.mkdirSync(path.join(tmp, "rules", language), { recursive: true });
    fs.writeFileSync(path.join(tmp, "rules", language, `${id}.yml`), YAML.stringify(config));
  };
  for (const rule of rules) {
    const config = { ...configs.get(rule.id), severity: rule.severity };
    writeRule(rule.language, rule.id, config);
    if (rule.language === "TypeScript") {
      writeRule("Tsx", `${rule.id}__tsx`, { ...config, id: `${rule.id}__tsx`, language: "Tsx" });
    }
  }
  const languageGlobs = javascript ? { languageGlobs: { tsx: JAVASCRIPT_GLOBS } } : {};
  fs.writeFileSync(path.join(tmp, "sgconfig.yml"), YAML.stringify({ ruleDirs: ["rules"], ...languageGlobs }));
  for (const lang of fileLanguages) {
    const config = { ruleDirs: ruleDirsFor(lang), ...(lang === "javascript" ? languageGlobs : {}) };
    fs.writeFileSync(path.join(tmp, `sgconfig-${lang}.yml`), YAML.stringify(config));
  }
  try {
    fs.renameSync(tmp, dir);
  } catch {
    // 別のプロセスが同時に書き終えた場合は、そちらを使う
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // 古い版の書き出しを片付ける
  for (const e of fs.readdirSync(paths.cacheDir)) {
    if (e.startsWith("sg-") && e !== `sg-${hash}` && !e.endsWith(".tmp")) {
      fs.rmSync(path.join(paths.cacheDir, e), { recursive: true, force: true });
    }
  }
  return result;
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
      warnings.push(t("resolve.warn.mandatoryPath", { glob, id }));
    }
    kept[glob] = { disable: disable.filter((d) => !mandatory.has(d)) };
  }
  return kept;
}

/** 有効にする候補の原則（並び順の手がかり：パックの順・パックの中の順） */
interface Candidate {
  p: Principle;
  pack: Pack;
  weight: number;
  packIdx: number;
  idx: number;
}

type SelectedPack = { pack: Pack; weight: number };

/** 原則を外す理由（外さないなら null）。必須の原則は無効にできないので、警告だけ残して有効のままにする */
function skipReason(p: Principle, profile: Profile, disabled: Set<string>, warnings: string[]): string | null {
  if (profile.phase === "prototype" && p.level === "advisory") return t("resolve.skip.prototype");
  if (!disabled.has(p.id)) return null;
  if (p.level !== "mandatory") return t("resolve.skip.disabled");
  warnings.push(t("resolve.warn.mandatoryDisable", { id: p.id }));
  return null;
}

/** 選んだパックの原則から、有効にする候補を選ぶ。同じ ID の原則が2つのパックにあればエラー */
function selectCandidates(
  selected: SelectedPack[],
  profile: Profile,
  warnings: string[],
): { candidates: Candidate[]; skipped: { id: string; reason: string }[] } {
  const disabled = new Set(profile.overrides.disable);
  const seen = new Map<string, string>();
  const candidates: Candidate[] = [];
  const skipped: { id: string; reason: string }[] = [];
  selected.forEach(({ pack, weight }, packIdx) => {
    pack.principles.forEach((p, idx) => {
      if (seen.has(p.id)) throw new Error(t("resolve.err.dupPrinciple", { id: p.id, a: String(seen.get(p.id)), b: pack.id }));
      seen.set(p.id, pack.id);
      const reason = skipReason(p, profile, disabled, warnings);
      if (reason) skipped.push({ id: p.id, reason });
      else candidates.push({ p, pack, weight, packIdx, idx });
    });
  });
  for (const id of disabled) {
    if (!seen.has(id)) warnings.push(t("resolve.warn.noSuchDisable", { id }));
  }
  return { candidates, skipped };
}

/** 優先の順（必須 → 既定 → 参考、同じ段では重みの大きい順、それからパックの順・パックの中の順）に並べる */
function sortCandidates(candidates: Candidate[]): Candidate[] {
  return [...candidates].sort(
    (a, b) =>
      LEVEL_RANK[a.p.level] - LEVEL_RANK[b.p.level] ||
      b.weight - a.weight ||
      a.packIdx - b.packIdx ||
      a.idx - b.idx,
  );
}

/** 有効な原則の静的ルール（試作の段階では info を外す）。止めるのは、必須の原則の error のルールだけ */
function activeRules(ranked: Candidate[], profile: Profile): ActiveRule[] {
  const rules: ActiveRule[] = [];
  for (const c of ranked) {
    for (const ruleId of c.p.checks.static ?? []) {
      const r = c.pack.rules.find((x) => x.id === ruleId)!;
      // off は使わないルール（ast-grep と同じ意味）。試作の段階では info も外す
      if (r.severity === "off") continue;
      if (profile.phase === "prototype" && r.severity === "info") continue;
      rules.push({
        id: r.id,
        principle: c.p.id,
        language: r.language,
        severity: r.severity,
        message: r.message,
        note: r.note,
        blocking: c.p.level === "mandatory" && r.severity === "error",
        excludePaths: c.pack.exclude_paths,
      });
    }
  }
  return rules;
}

/** 設定と複製したパックから、有効な原則・ルール・ast-grep の設定をまとめ、キャッシュに書く */
export function compile(paths: ProjectPaths): Compiled {
  const profile = readProfile(paths.profile);
  const selected = loadSelectedPacks(paths, profile);
  const warnings: string[] = [];
  const { candidates, skipped } = selectCandidates(selected, profile, warnings);
  const mandatory = new Set(candidates.filter((c) => c.p.level === "mandatory").map((c) => c.p.id));
  const effective: Profile = {
    ...profile,
    overrides: { ...profile.overrides, paths: pathOverridesWithoutMandatory(profile.overrides.paths, mandatory, warnings) },
  };
  const ranked = sortCandidates(candidates);
  const principles: ActivePrinciple[] = ranked.map((c, rank) => ({
    ...c.p,
    pack: c.pack.id,
    packName: c.pack.name,
    weight: c.weight,
    rank,
  }));
  const rules = activeRules(ranked, profile);

  const hash = inputsHash(paths);
  fs.mkdirSync(paths.cacheDir, { recursive: true });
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
    rules,
    ...writeAstGrepConfig(paths, hash, selected.map((s) => s.pack), rules),
    warnings,
  };
  writeFileAtomic(path.join(paths.cacheDir, "compiled.json"), JSON.stringify(compiled, null, 2));
  return compiled;
}

/** キャッシュが最新ならそれを使い、設定やパックが変わっていれば作り直す */
export function loadCompiled(paths: ProjectPaths): Compiled {
  const file = path.join(paths.cacheDir, "compiled.json");
  try {
    const cached = JSON.parse(fs.readFileSync(file, "utf8")) as Compiled;
    if (
      cached.compilerVersion === COMPILER_VERSION &&
      cached.inputsHash === inputsHash(paths) &&
      fs.existsSync(cached.sgconfig)
    ) {
      return cached;
    }
  } catch {
    // キャッシュがない・壊れている場合は作り直す
  }
  return compile(paths);
}
