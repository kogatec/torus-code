import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { Lang } from "./i18n.ts";
import { asPlain, isPlain, plainOrUndefined, type PlainObject } from "./shape.ts";

/**
 * パックの翻訳（locales/<lang>.yaml）を読み、日本語の元に重ねる。検査の挙動を決める項目は翻訳では変えない
 */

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
    const out: PlainObject = { ...base };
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
function restoreFixed(merged: PlainObject, raw: PlainObject, fixed: readonly string[]): void {
  for (const key of fixed) {
    if (Object.hasOwn(raw, key)) merged[key] = raw[key];
    else delete merged[key];
  }
}

/** 翻訳が対応表でなければ（文字列など）無視する */
export function overlayPack(meta: PlainObject, over: unknown): PlainObject {
  if (!isPlain(over)) return meta;
  const merged = asPlain(mergeLocale(meta, over));
  restoreFixed(merged, meta, PACK_FIXED);
  return merged;
}

/** 原則の翻訳を重ねる（ID・水準・検査のルールなど、挙動を決める項目は元のまま） */
export function overlayPrinciple(raw: PlainObject, over: unknown): PlainObject {
  if (!isPlain(over)) return raw;
  const merged = asPlain(mergeLocale(raw, over));
  restoreFixed(merged, raw, PRINCIPLE_FIXED);
  // 検査のルールの対応づけ（checks.static）は翻訳では変えない
  if (isPlain(merged.checks)) {
    const checks: PlainObject = { ...merged.checks };
    if (isPlain(raw.checks) && Object.hasOwn(raw.checks, "static")) checks.static = raw.checks.static;
    else delete checks.static;
    merged.checks = checks;
  }
  return merged;
}

/** パックの翻訳。対応表でない部分は読まない（日本語のまま使う）。principles・rules は ID ごとの項目 */
export interface PackLocale {
  pack?: PlainObject;
  principles?: Record<string, PlainObject>;
  rules?: Record<string, PlainObject>;
}

/** ID ごとの項目のうち、対応表のものだけ（対応表でない項目の翻訳は、もともと使わない） */
function plainEntries(v: unknown): Record<string, PlainObject> | undefined {
  if (!isPlain(v)) return undefined;
  const entries: Record<string, PlainObject> = {};
  for (const [id, entry] of Object.entries(v)) {
    if (isPlain(entry) && !UNSAFE_KEYS.has(id)) entries[id] = entry;
  }
  return entries;
}

/** パックの翻訳（locales/<lang>.yaml）。日本語が元なので ja では読まない。ない・壊れている・形が違うときは null（日本語のまま使う） */
export function readLocale(dir: string, lang: Lang): PackLocale | null {
  if (lang === "ja") return null;
  const file = path.join(dir, "locales", `${lang}.yaml`);
  let doc: unknown;
  try {
    doc = YAML.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!isPlain(doc)) return null;
  return { pack: plainOrUndefined(doc.pack), principles: plainEntries(doc.principles), rules: plainEntries(doc.rules) };
}
