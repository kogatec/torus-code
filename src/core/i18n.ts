import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { readOsLocale } from "./oslocale.ts";
import { PLUGIN_ROOT } from "./paths.ts";

export type Lang = "ja" | "en";

export const LANGS: readonly Lang[] = ["ja", "en"];
export const DEFAULT_LANG: Lang = "en";

type Dict = Record<string, string | string[]>;

function asLang(v: unknown): Lang | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  return s === "ja" || s === "en" ? s : null;
}

/** ロケール名（ja_JP.UTF-8 など）から言語を決める。空なら null、ja で始まれば ja、ほかは en（C や POSIX も en） */
function fromLocale(v: string | undefined): Lang | null {
  const s = (v ?? "").trim();
  if (s === "") return null;
  return s.toLowerCase().startsWith("ja") ? "ja" : "en";
}

/** profile.yaml の lang だけを読む。ファイルがない・読めない・不正な値なら null（ここでは検証でエラーにしない） */
function langFromProfile(profileFile: string | undefined): Lang | null {
  if (!profileFile) return null;
  try {
    const raw = YAML.parse(fs.readFileSync(profileFile, "utf8"));
    return asLang(raw?.lang);
  } catch {
    return null;
  }
}

export interface ResolveOptions {
  /** .torus/profile.yaml の場所。省略するか、読めないときは、profile を飛ばして環境変数で決める */
  profileFile?: string;
  env?: NodeJS.ProcessEnv;
  /** OS の表示言語（例：ja-JP）を返す関数。省略時は readOsLocale。テストでは差し替えて、PC に左右されないようにする */
  osLocale?: () => string | null;
}

/**
 * 言語の決め方（上ほど優先）：TORUS_LANG → profile.yaml の lang → LC_ALL → LC_MESSAGES → LANG → OS の表示言語 → 既定（en）。
 * Mac の Claude Code などで LANG が空でも、PC の言語に合わせられるように、最後に OS の設定を見る
 */
export function resolveLang(opts: ResolveOptions = {}): Lang {
  const env = opts.env ?? process.env;
  const explicit = asLang(env.TORUS_LANG);
  if (explicit) return explicit;
  const fromProfile = langFromProfile(opts.profileFile);
  if (fromProfile) return fromProfile;
  for (const name of ["LC_ALL", "LC_MESSAGES", "LANG"]) {
    const found = fromLocale(env[name]);
    if (found) return found;
  }
  return fromLocale((opts.osLocale ?? readOsLocale)() ?? undefined) ?? DEFAULT_LANG;
}

// torus-allow MNT-STATE-013: 言語はプロセスの入口で1回決める値で、全モジュールが t() で参照するため、モジュールの状態として持つ
let current: Lang | null = null;

/**
 * プロセスの入口で、profile の場所を探す処理（作業フォルダが消えていると例外になりうる）も含めて言語を決める。
 * 探せなかったときは profile を飛ばして環境変数で決め、例外は出さない（フックを失敗させないため）
 */
export function initLangSafely(findProfile: () => string | undefined): Lang {
  let profileFile: string | undefined;
  try {
    profileFile = findProfile();
  } catch {
    profileFile = undefined;
  }
  return initLang({ profileFile });
}

/** プロセスの入口（CLI の main、hook、mcp）で言語を決める */
export function initLang(opts: ResolveOptions = {}): Lang {
  current = resolveLang(opts);
  return current;
}

/** 言語を直接決める。null で、決めていない状態（環境変数だけで都度決める）に戻す */
export function setLang(lang: Lang | null): void {
  current = lang;
}

export function currentLang(): Lang {
  return current ?? resolveLang();
}

/** 辞書の置き場所。環境変数 TORUS_LOCALES_DIR で差し替えられる（壊れた辞書のテスト用） */
export function localesDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.TORUS_LOCALES_DIR ? path.resolve(env.TORUS_LOCALES_DIR) : path.join(PLUGIN_ROOT, "locales");
}

type Loaded = { dict: Dict } | { error: string };
const dicts = new Map<string, Loaded>();

function isEntry(v: unknown): boolean {
  return typeof v === "string" || (Array.isArray(v) && v.every((x) => typeof x === "string"));
}

function loadDict(lang: Lang): Loaded {
  const file = path.join(localesDir(), `${lang}.json`);
  let loaded = dicts.get(file);
  if (!loaded) {
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !Object.values(raw).every(isEntry)) {
        throw new Error("not a flat object of strings");
      }
      loaded = { dict: raw as Dict };
    } catch (err) {
      loaded = { error: `${file}: ${(err as Error).message}` };
    }
    dicts.set(file, loaded);
  }
  return loaded;
}

function dictOf(lang: Lang): Dict {
  const loaded = loadDict(lang);
  return "dict" in loaded ? loaded.dict : {};
}

/** 読めない辞書（ファイルがない・JSON が壊れている・形が違う）の一覧。空なら問題なし */
export function dictionaryProblems(): { lang: Lang; message: string }[] {
  return LANGS.flatMap((lang) => {
    const loaded = loadDict(lang);
    return "error" in loaded ? [{ lang, message: loaded.error }] : [];
  });
}

/** 辞書の値は文字列か、文字列の配列（改行でつなぐ） */
export function entryText(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v.join("\n") : v;
}

/** 今の言語の辞書 → ja → キーそのもの、の順で引き、{name} を vars で置き換える */
export function t(key: string, vars: Record<string, string | number> = {}): string {
  const own = (lang: Lang): string | undefined => {
    const dict = dictOf(lang);
    return Object.hasOwn(dict, key) ? entryText(dict[key]) : undefined;
  };
  const text = own(currentLang()) ?? own("ja") ?? key;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole));
}

/** 辞書のキーと値（テスト用） */
export function dictionary(lang: Lang): Dict {
  return dictOf(lang);
}
