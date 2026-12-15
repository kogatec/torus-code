import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { currentLang, t, type Lang } from "./i18n.ts";
import { overlayPack, overlayPrinciple, readLocale } from "./packLocale.ts";
import { asPlain, isOneOf, isPlain, plainOrUndefined, stringListOrUndefined, stringOrUndefined, type PlainObject } from "./shape.ts";

export { readLocale, type PackLocale } from "./packLocale.ts";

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
  severity: RuleSeverity;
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
  return stringListOrUndefined(v) ?? [];
}


/** 「なし」は空として扱う（原則ファイルで項目がないことを明示するため） */
function optionalText(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t === "" || t === "なし" ? undefined : t;
}

/** styles の重み（数として読めない項目は捨てる） */
function numberRecord(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(asPlain(v))) {
    const n = Number(value);
    if (Number.isFinite(n)) out[key] = n;
  }
  return out;
}

/** 文字列の値だけの対応表（パックの verification）。書いていなければ undefined */
function stringRecord(v: unknown): Record<string, string> | undefined {
  if (!isPlain(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(v)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function appliesWhenOf(v: unknown): Principle["applies_when"] {
  if (!isPlain(v)) return undefined;
  return { languages: stringListOrUndefined(v.languages), layers: stringListOrUndefined(v.layers) };
}

function exampleOf(v: unknown): Principle["example"] {
  if (!isPlain(v)) return undefined;
  return { bad: String(v.bad ?? ""), good: String(v.good ?? "") };
}

/** 原則の緊張関係（どの軸を増やす・減らす向きか）。形の違う項目は捨てる */
function tensionsOf(v: unknown): NonNullable<Principle["tensions"]> {
  if (!Array.isArray(v)) return [];
  const out: NonNullable<Principle["tensions"]> = [];
  for (const item of v) {
    if (!isPlain(item) || typeof item.axis !== "string") continue;
    if (item.direction === "more" || item.direction === "less") out.push({ axis: item.axis, direction: item.direction });
  }
  return out;
}

/** 外部の道具での検査の案内（engine と rule の組）。形の違う項目は捨てる */
function externalChecksOf(v: unknown): { engine: string; rule: string }[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isPlain).map((item) => ({ engine: String(item.engine ?? ""), rule: String(item.rule ?? "") }));
}

function loadPrinciple(file: string, locale?: PlainObject): Principle {
  const raw = overlayPrinciple(asPlain(readYaml(file)), locale);
  if (typeof raw.id !== "string") throw new Error(t("packs.err.noId", { file }));
  const level = raw.level;
  if (!isOneOf(level, LEVELS)) throw new Error(t("packs.err.badLevel", { file, level: String(level) }));
  const checks = asPlain(raw.checks);
  return {
    id: raw.id,
    version: String(raw.version ?? "0.0.0"),
    title: String(raw.title ?? raw.id),
    summary: String(raw.summary ?? raw.title ?? raw.id),
    level,
    styles: numberRecord(raw.styles),
    applies_when: appliesWhenOf(raw.applies_when),
    not_when: asStringList(raw.not_when),
    rationale: String(raw.rationale ?? "").trim(),
    checks: {
      static: asStringList(checks.static),
      review: optionalText(checks.review),
      tests: optionalText(checks.tests),
      external: externalChecksOf(checks.external),
    },
    example: exampleOf(raw.example),
    tensions: tensionsOf(raw.tensions),
    evidence: plainOrUndefined(raw.evidence),
  };
}

/** ルールの重さとして許す値 */
export const SEVERITIES: readonly Severity[] = ["error", "warning", "info", "hint"];

/** ルールの重さ。off は ast-grep と同じく「使わない」（compile で外す） */
export type RuleSeverity = Severity | "off";

/** ルールの重さを読む。書いていない・知らない値は warning */
function ruleSeverityOf(v: unknown): RuleSeverity {
  if (v === "off") return "off";
  return isOneOf(v, SEVERITIES) ? v : "warning";
}

/** ルールのファイルの1文書を読む。ID のない文書は null（読み飛ばす）。翻訳があれば message・note を差し替える */
function ruleFromDocument(js: unknown, file: string, locale?: Record<string, PlainObject>): RuleDoc | null {
  if (!isPlain(js) || typeof js.id !== "string" || !js.id) return null;
  const config = js;
  const id = js.id;
  const text = locale?.[id];
  const message = stringOrUndefined(text?.message);
  if (message !== undefined) config.message = message;
  const note = stringOrUndefined(text?.note);
  if (note !== undefined) config.note = note;
  const principle = asPlain(config.metadata).principle;
  if (typeof principle !== "string") throw new Error(t("packs.err.noMetaPrinciple", { file, id }));
  return {
    id,
    language: String(config.language ?? ""),
    severity: ruleSeverityOf(config.severity),
    message: stringOrUndefined(config.message) ?? "",
    note: stringOrUndefined(config.note),
    principle,
    config,
  };
}

function loadRules(rulesDir: string, locale?: Record<string, PlainObject>): RuleDoc[] {
  if (!fs.existsSync(rulesDir)) return [];
  const rules: RuleDoc[] = [];
  for (const f of fs.readdirSync(rulesDir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    const file = path.join(rulesDir, f);
    for (const doc of YAML.parseAllDocuments(fs.readFileSync(file, "utf8"))) {
      if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0].message}`);
      const rule = ruleFromDocument(doc.toJS(), file, locale);
      if (rule) rules.push(rule);
    }
  }
  return rules;
}

/** dir のパックを読む。原則ファイルの欠け・ID の食い違い・存在しないルールへの参照はエラーにする */
export function loadPack(dir: string, lang: Lang = currentLang()): Pack {
  const locale = readLocale(dir, lang);
  const meta = overlayPack(asPlain(readYaml(path.join(dir, "pack.yaml"))), locale?.pack);
  const packId = meta.id;
  if (typeof packId !== "string" || !packId) throw new Error(t("packs.err.noPackId", { dir }));
  const order = asStringList(meta.principles);
  const principles = order.map((id) => {
    const file = path.join(dir, "principles", `${id}.yaml`);
    if (!fs.existsSync(file)) throw new Error(t("packs.err.noPrincipleFile", { pack: packId, id }));
    const p = loadPrinciple(file, locale?.principles?.[id]);
    if (p.id !== id) throw new Error(t("packs.err.idMismatch", { file, id: p.id }));
    return p;
  });
  const rules = loadRules(path.join(dir, "rules"), locale?.rules);
  const ruleIds = new Set(rules.map((r) => r.id));
  for (const p of principles) {
    for (const r of p.checks.static ?? []) {
      if (!ruleIds.has(r)) throw new Error(t("packs.err.noRule", { pack: packId, id: p.id, rule: r }));
    }
  }
  return {
    id: packId,
    version: String(meta.version ?? "0.0.0"),
    name: String(meta.name ?? packId),
    description: String(meta.description ?? ""),
    values: asStringList(meta.values),
    suited_for: asStringList(meta.suited_for),
    tradeoffs: asStringList(meta.tradeoffs),
    ...(meta.tier === "pro" ? { tier: "pro" as const } : {}),
    languages: asStringList(meta.languages),
    exclude_paths: asStringList(meta.exclude_paths),
    principles,
    rules,
    verification: stringRecord(meta.verification),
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
