import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { isPlainName, PLAIN_NAME_HINT } from "./paths.ts";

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
  /** 検査できる言語（paths.ts の Language の名前）。JavaScript の検査は、ここに javascript があるときだけ有効にする */
  languages: string[];
  exclude_paths: string[];
  principles: Principle[];
  rules: RuleDoc[];
  verification?: Record<string, string>;
  dir: string;
}

const LEVELS: readonly Level[] = ["mandatory", "default", "advisory"];

/**
 * ルール ID と言語は、コンパイルしたルールのファイル名とフォルダ名になる（resolve.ts）。
 * ルール ID は英数字を「-」「_」「.」の1文字でつないだ形に限る。区切り文字や「..」を作れず、Tsx 用の複製に付ける
 * 「__tsx」とも重ならない。大文字も使えるが、重複は大文字小文字を区別せずに確かめる（ruleIdKey）
 */
const RULE_ID = /^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*$/;
const RULE_LANGUAGE = /^[A-Za-z][A-Za-z0-9]*$/;
const RENAME_HINT = "ID を変えたら、参照している原則の checks.static も直して torus lock を実行してください";

/**
 * ルール ID の重複を確かめるときの形。macOS や Windows のファイルシステムは大文字小文字を区別しないので、
 * 大文字小文字だけが違う ID はキャッシュの同じファイルになり、片方のルールがもう片方を置き換えてしまう
 */
export function ruleIdKey(id: string): string {
  return id.toLowerCase();
}

/**
 * パックの中のファイルを読む前に、途中にシンボリックリンクがないことを確かめる。たどるとパックの外の
 * ファイルを読み、YAML の読み込みエラーの文に、その中身（秘密情報など）が出てしまう
 */
function assertNoLink(dir: string, rel: string): void {
  let current = dir;
  for (const part of rel.split("/")) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) return;
    if (stat.isSymbolicLink()) throw new Error(`${current}: シンボリックリンクは読みません（パックの外のファイルを指せるため）`);
  }
}

function readYaml(file: string): unknown {
  try {
    return YAML.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} を読めません: ${(err as Error).message}`);
  }
}

function asStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

/** 「なし」は空として扱う（原則ファイルで項目がないことを明示するため） */
function optionalText(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t === "" || t === "なし" ? undefined : t;
}

function loadPrinciple(file: string): Principle {
  const raw = readYaml(file) as Record<string, any>;
  if (!raw || typeof raw.id !== "string") throw new Error(`${file}: id がありません`);
  if (!LEVELS.includes(raw.level)) throw new Error(`${file}: level が不正です（${raw.level}）`);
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

/** ルール ID と言語の形を確かめる */
function assertRuleNames(file: string, id: unknown, language: unknown): void {
  if (typeof id !== "string" || !RULE_ID.test(id)) {
    throw new Error(`${file}: ルール ID ${String(id)} は使えません（英数字と、その間の - _ . だけにしてください。${RENAME_HINT}）`);
  }
  if (language === undefined) throw new Error(`${file}: ${id} に language がありません`);
  if (typeof language !== "string" || !RULE_LANGUAGE.test(language)) {
    throw new Error(`${file}: ${id} の language ${String(language)} は使えません（TypeScript・Python など、ast-grep の言語名を書いてください）`);
  }
}

function loadRules(dir: string): RuleDoc[] {
  assertNoLink(dir, "rules");
  const rulesDir = path.join(dir, "rules");
  if (!fs.existsSync(rulesDir)) return [];
  const rules: RuleDoc[] = [];
  const seen = new Map<string, string>();
  for (const f of fs.readdirSync(rulesDir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    assertNoLink(dir, `rules/${f}`);
    const file = path.join(rulesDir, f);
    for (const doc of YAML.parseAllDocuments(fs.readFileSync(file, "utf8"))) {
      if (doc.errors.length) throw new Error(`${file}: ${doc.errors[0].message}`);
      const config = doc.toJS() as Record<string, any>;
      if (!config?.id) continue;
      const principle = config.metadata?.principle;
      if (typeof principle !== "string") throw new Error(`${file}: ${config.id} に metadata.principle がありません`);
      assertRuleNames(file, config.id, config.language);
      const other = seen.get(ruleIdKey(config.id));
      if (other !== undefined) {
        const caseNote = other === config.id ? "" : `（${other} と大文字小文字だけが違います）`;
        throw new Error(`${file}: ルール ID ${config.id} がパックの中で重複しています${caseNote}`);
      }
      seen.set(ruleIdKey(config.id), config.id);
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
export function loadPack(dir: string): Pack {
  assertNoLink(dir, "pack.yaml");
  const meta = readYaml(path.join(dir, "pack.yaml")) as Record<string, any>;
  if (!meta?.id) throw new Error(`${dir}/pack.yaml: id がありません`);
  const order = asStringList(meta.principles);
  const principles = order.map((id) => {
    // 原則 ID はファイル名になるので、principles/ の外を指せない名前だけを受け付ける
    if (!isPlainName(id)) throw new Error(`${meta.id}: 原則 ID ${id} は使えません（${PLAIN_NAME_HINT}）`);
    assertNoLink(dir, `principles/${id}.yaml`);
    const file = path.join(dir, "principles", `${id}.yaml`);
    if (!fs.existsSync(file)) throw new Error(`${meta.id}: 原則ファイル ${id}.yaml がありません`);
    const p = loadPrinciple(file);
    if (p.id !== id) throw new Error(`${file}: id が一致しません（${p.id}）`);
    return p;
  });
  const rules = loadRules(dir);
  const ruleIds = new Set(rules.map((r) => r.id));
  for (const p of principles) {
    for (const r of p.checks.static ?? []) {
      if (!ruleIds.has(r)) throw new Error(`${meta.id}: ${p.id} が存在しないルール ${r} を参照しています`);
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
  return rel === "pack.yaml" || /^(principles|rules)\/[^/]+\.ya?ml$/.test(rel);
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

export function copyPack(srcDir: string, destDir: string): void {
  fs.rmSync(destDir, { recursive: true, force: true });
  for (const rel of listFiles(srcDir, isPackContent)) {
    const dest = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(srcDir, rel), dest);
  }
}

export interface PackDiff {
  added: string[];
  removed: string[];
  changed: string[];
  rulesChanged: boolean;
}

/** 2つの版のパックを原則単位で比べる（torus update で差分を見せるため） */
export function diffPacks(oldPack: Pack, newPack: Pack): PackDiff {
  const key = (p: Principle) => JSON.stringify(p);
  const oldMap = new Map(oldPack.principles.map((p) => [p.id, key(p)]));
  const newMap = new Map(newPack.principles.map((p) => [p.id, key(p)]));
  const ruleKey = (pack: Pack) => JSON.stringify(pack.rules.map((r) => r.config));
  return {
    added: [...newMap.keys()].filter((id) => !oldMap.has(id)),
    removed: [...oldMap.keys()].filter((id) => !newMap.has(id)),
    changed: [...newMap.keys()].filter((id) => oldMap.has(id) && oldMap.get(id) !== newMap.get(id)),
    rulesChanged: ruleKey(oldPack) !== ruleKey(newPack),
  };
}
