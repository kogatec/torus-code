import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { currentLang, t, type Lang } from "./i18n.ts";

export type Level = "mandatory" | "default" | "advisory";
export type Severity = "error" | "warning" | "info" | "hint";

export interface Principle {
  id: string;
  version: string;
  title: string;
  summary: string;
  level: Level;
  styles: Record<string, number>;
  applies_when?: { languages?: string[]; layers?: string[] };
  not_when?: string[];
  rationale: string;
  checks: {
    static?: string[];
    review?: string;
    tests?: string;
    external?: { engine: string; rule: string }[];
  };
  example?: { bad: string; good: string };
  tensions?: { axis: string; direction: "more" | "less" }[];
  evidence?: Record<string, unknown>;
}

export interface RuleDoc {
  id: string;
  language: string;
  severity: Severity;
  message: string;
  note?: string;
  principle: string;
  /** ast-grep のルール設定そのもの（コンパイル時に書き出す） */
  config: Record<string, unknown>;
}

export interface Pack {
  id: string;
  version: string;
  name: string;
  description: string;
  values: string[];
  suited_for: string[];
  tradeoffs: string[];
  /** "pro" のパックは、選ぶときに権利（features の pack:<id>）が要る。なければ無料 */
  tier?: "pro";
  /** 検査できる言語（paths.ts の Language の名前）。JavaScript の検査は、ここに javascript があるときだけ有効にする */
  languages: string[];
  exclude_paths: string[];
  principles: Principle[];
  rules: RuleDoc[];
  verification?: Record<string, string>;
  dir: string;
}

const LEVELS: readonly Level[] = ["mandatory", "default", "advisory"];

function readYaml(file: string): unknown {
  try {
    return YAML.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(t("packs.err.unreadable", { file, message: (err as Error).message }));
  }
}

function asStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

function isPlain(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** 値の種類（文字列・数値などの葉、リスト、対応表）。翻訳は元と同じ種類のときだけ重ねる */
function kindOf(v: unknown): string {
  if (Array.isArray(v)) return "list";
  if (isPlain(v)) return "map";
  return typeof v;
}

/**
 * 翻訳（over）を元（base）に重ねる。対応表は入れ子ごとに深くマージし、リストは同じ番号の要素どうしを重ねる
 * （要素が対応表なら深くマージ、文字列なら置き換え。翻訳のリストが短ければ残りは元のまま、長い分は捨てる。{} は「元のまま」）。
 * 元と値の種類が違う項目（文字列・リスト・対応表）は、その項目の翻訳を無視する。元が「なし」（項目がないことの印）なら訳を使わない
 */
function mergeLocale(base: unknown, over: unknown): unknown {
  if (over === undefined || over === null) return base;
  if (base === undefined) return over;
  if (kindOf(base) !== kindOf(over)) return base;
  if (isPlain(base) && isPlain(over)) {
    const out: Record<string, any> = { ...base };
    for (const [key, value] of Object.entries(over)) {
      if (UNSAFE_KEYS.has(key)) continue;
      out[key] = mergeLocale(base[key], value);
    }
    return out;
  }
  if (Array.isArray(base) && Array.isArray(over)) return base.map((item, i) => (i < over.length ? mergeLocale(item, over[i]) : item));
  if (typeof base === "string" && base.trim() === "なし") return base;
  return over;
}

/** 翻訳で上書きさせない項目（検査の挙動を決めるもの） */
const PACK_FIXED = ["id", "version", "tier", "languages", "exclude_paths", "principles"];
const PRINCIPLE_FIXED = ["id", "version", "level", "styles", "applies_when", "tensions", "evidence"];

/** merged の fixed の項目を、元の値（元になければ取り除く）に戻す */
function restoreFixed(merged: Record<string, any>, raw: Record<string, any>, fixed: readonly string[]): void {
  for (const key of fixed) {
    if (Object.hasOwn(raw, key)) merged[key] = raw[key];
    else delete merged[key];
  }
}

/** 翻訳が対応表でなければ（文字列など）無視する */
function overlayPack(meta: Record<string, any>, over: unknown): Record<string, any> {
  if (!isPlain(over)) return meta;
  const merged = mergeLocale(meta, over) as Record<string, any>;
  restoreFixed(merged, meta, PACK_FIXED);
  return merged;
}

function overlayPrinciple(raw: Record<string, any>, over: unknown): Record<string, any> {
  if (!isPlain(over) || !isPlain(raw)) return raw;
  const merged = mergeLocale(raw, over) as Record<string, any>;
  restoreFixed(merged, raw, PRINCIPLE_FIXED);
  // 検査のルールの対応づけ（checks.static）は翻訳では変えない
  if (isPlain(merged.checks)) {
    merged.checks = { ...merged.checks };
    if (isPlain(raw.checks) && Object.hasOwn(raw.checks, "static")) merged.checks.static = raw.checks.static;
    else delete merged.checks.static;
  }
  return merged;
}

export interface PackLocale {
  pack?: Record<string, any>;
  principles?: Record<string, any>;
  rules?: Record<string, any>;
}

/** パックの翻訳（locales/<lang>.yaml）。日本語が元なので ja では読まない。ない・壊れている・形が違うときは null（日本語のまま使う） */
export function readLocale(dir: string, lang: Lang): PackLocale | null {
  if (lang === "ja") return null;
  const file = path.join(dir, "locales", `${lang}.yaml`);
  try {
    const doc = YAML.parse(fs.readFileSync(file, "utf8"));
    return isPlain(doc) ? doc : null;
  } catch {
    return null;
  }
}

/** 「なし」は空として扱う（原則ファイルで項目がないことを明示するため） */
function optionalText(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t === "" || t === "なし" ? undefined : t;
}

function loadPrinciple(file: string, locale?: Record<string, any>): Principle {
  const raw = overlayPrinciple(readYaml(file) as Record<string, any>, locale);
  if (!raw || typeof raw.id !== "string") throw new Error(t("packs.err.noId", { file }));
  if (!LEVELS.includes(raw.level)) throw new Error(t("packs.err.badLevel", { file, level: String(raw.level) }));
  const checks = raw.checks ?? {};
  return {
    id: raw.id,
    version: String(raw.version ?? "0.0.0"),
    title: String(raw.title ?? raw.id),
    summary: String(raw.summary ?? raw.title ?? raw.id),
    level: raw.level,
    styles: raw.styles ?? {},
    applies_when: raw.applies_when,
    not_when: asStringList(raw.not_when),
    rationale: String(raw.rationale ?? "").trim(),
    checks: {
      static: asStringList(checks.static),
      review: optionalText(checks.review),
      tests: optionalText(checks.tests),
      external: Array.isArray(checks.external) ? checks.external : [],
    },
    example: raw.example,
    tensions: Array.isArray(raw.tensions) ? raw.tensions : [],
    evidence: raw.evidence,
  };
}

function loadRules(rulesDir: string, locale?: Record<string, any>): RuleDoc[] {
  if (!fs.existsSync(rulesDir)) return [];
  const rules: RuleDoc[] = [];
  for (const f of fs.readdirSync(rulesDir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const file = path.join(rulesDir, f);
    for (const doc of YAML.parseAllDocuments(fs.readFileSync(file, "utf8"))) {
      if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0].message}`);
      const config = doc.toJS() as Record<string, any>;
      if (!config?.id) continue;
      const text = locale?.[config.id];
      if (isPlain(text)) {
        if (typeof text.message === "string") config.message = text.message;
        if (typeof text.note === "string") config.note = text.note;
      }
      const principle = config.metadata?.principle;
      if (typeof principle !== "string") throw new Error(t("packs.err.noMetaPrinciple", { file, id: config.id }));
      rules.push({
        id: config.id,
        language: config.language,
        severity: config.severity ?? "warning",
        message: config.message ?? "",
        note: config.note,
        principle,
        config,
      });
    }
  }
  return rules;
}

/** dir のパックを読む。原則ファイルの欠け・ID の食い違い・存在しないルールへの参照はエラーにする */
export function loadPack(dir: string, lang: Lang = currentLang()): Pack {
  const locale = readLocale(dir, lang);
  const meta = overlayPack(readYaml(path.join(dir, "pack.yaml")) as Record<string, any>, locale?.pack);
  if (!meta?.id) throw new Error(t("packs.err.noPackId", { dir }));
  const order = asStringList(meta.principles);
  const principles = order.map((id) => {
    const file = path.join(dir, "principles", `${id}.yaml`);
    if (!fs.existsSync(file)) throw new Error(t("packs.err.noPrincipleFile", { pack: meta.id, id }));
    const p = loadPrinciple(file, isPlain(locale?.principles) ? locale.principles[id] : undefined);
    if (p.id !== id) throw new Error(t("packs.err.idMismatch", { file, id: p.id }));
    return p;
  });
  const rules = loadRules(path.join(dir, "rules"), isPlain(locale?.rules) ? locale.rules : undefined);
  const ruleIds = new Set(rules.map((r) => r.id));
  for (const p of principles) {
    for (const r of p.checks.static ?? []) {
      if (!ruleIds.has(r)) throw new Error(t("packs.err.noRule", { pack: meta.id, id: p.id, rule: r }));
    }
  }
  return {
    id: meta.id,
    version: String(meta.version ?? "0.0.0"),
    name: String(meta.name ?? meta.id),
    description: String(meta.description ?? ""),
    values: asStringList(meta.values),
    suited_for: asStringList(meta.suited_for),
    tradeoffs: asStringList(meta.tradeoffs),
    ...(meta.tier === "pro" ? { tier: "pro" as const } : {}),
    languages: asStringList(meta.languages),
    exclude_paths: asStringList(meta.exclude_paths),
    principles,
    rules,
    verification: meta.verification,
    dir,
  };
}

/** dir 直下で pack.yaml を持つディレクトリをすべて読む */
export function listPacks(dir: string): Pack[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, "pack.yaml")))
    .map((e) => loadPack(path.join(dir, e.name)))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** パックとして配る（プロジェクトに複製する）ファイル。ルールのテストは含めない */
export function isPackContent(rel: string): boolean {
  return rel === "pack.yaml" || /^(principles|rules|locales)\/[^/]+\.ya?ml$/.test(rel);
}

export function listFiles(dir: string, filter: (rel: string) => boolean = () => true): string[] {
  const out: string[] = [];
  const walk = (sub: string) => {
    for (const e of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) walk(rel);
      else if (filter(rel)) out.push(rel);
    }
  };
  walk("");
  return out.sort();
}

/** パックの中身から作るハッシュ。lock.json で「勝手に変わっていないか」を確かめるのに使う */
export function hashPackDir(dir: string): string {
  const h = crypto.createHash("sha256");
  for (const rel of listFiles(dir, isPackContent)) {
    h.update(rel).update("\0").update(fs.readFileSync(path.join(dir, rel))).update("\0");
  }
  return h.digest("hex").slice(0, 16);
}

/** パックを写す（原則・ルール・翻訳と、パック自身のライセンスがあればそれも） */
export function copyPack(srcDir: string, destDir: string): void {
  fs.rmSync(destDir, { recursive: true, force: true });
  for (const rel of listFiles(srcDir, isPackContent)) {
    const dest = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(srcDir, rel), dest);
  }
  // パック自身のライセンス（Team パックの BSL）は、写しにも必ず添える。中身のハッシュには入れない
  const license = path.join(srcDir, PACK_LICENSE_FILE);
  if (fs.existsSync(license)) fs.copyFileSync(license, path.join(destDir, PACK_LICENSE_FILE));
}

/** パックごとのライセンスの文書の名前（Team パックだけが持つ） */
export const PACK_LICENSE_FILE = "LICENSE";

export interface PackDiff {
  added: string[];
  removed: string[];
  changed: string[];
  rulesChanged: boolean;
  /** 翻訳（locales/）の変更があるか */
  localesChanged: boolean;
}

/** 2つの版のパックを原則単位で比べる（torus update で差分を見せるため） */
export function diffPacks(oldPack: Pack, newPack: Pack): PackDiff {
  const key = (p: Principle) => JSON.stringify(p);
  const oldMap = new Map(oldPack.principles.map((p) => [p.id, key(p)]));
  const newMap = new Map(newPack.principles.map((p) => [p.id, key(p)]));
  const ruleKey = (pack: Pack) => JSON.stringify(pack.rules.map((r) => r.config));
  const localeKey = (pack: Pack) =>
    JSON.stringify(
      fs.existsSync(path.join(pack.dir, "locales"))
        ? listFiles(pack.dir, (rel) => rel.startsWith("locales/")).map((rel) => [rel, fs.readFileSync(path.join(pack.dir, rel), "utf8")])
        : [],
    );
  return {
    added: [...newMap.keys()].filter((id) => !oldMap.has(id)),
    removed: [...oldMap.keys()].filter((id) => !newMap.has(id)),
    changed: [...newMap.keys()].filter((id) => oldMap.has(id) && oldMap.get(id) !== newMap.get(id)),
    rulesChanged: ruleKey(oldPack) !== ruleKey(newPack),
    localesChanged: localeKey(oldPack) !== localeKey(newPack),
  };
}
