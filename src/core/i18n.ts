import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";

export type Lang = "en" | "ja";
type Dictionary = Record<string, string | string[]>;
type Values = Record<string, string | number | undefined>;

const dictionaries = new Map<Lang, Dictionary>();

/** Optional display data must never prevent a check, JSON response, or hook decision. */
export function readDisplayJson(file: URL): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function dictionary(lang: Lang): Dictionary {
  const cached = dictionaries.get(lang);
  if (cached !== undefined) return cached;
  const filename = lang === "ja" ? "ja.json" : "en.json";
  const contents = readDisplayJson(new URL("../../locales/" + filename, import.meta.url));
  const parsed = Object.fromEntries(
    contents !== null && typeof contents === "object" && !Array.isArray(contents)
      ? Object.entries(contents).filter(([, v]) => typeof v === "string" ||
        (Array.isArray(v) && v.every((line) => typeof line === "string")))
      : [],
  ) as Dictionary;
  dictionaries.set(lang, parsed);
  return parsed;
}
const language = new AsyncLocalStorage<Lang>();

/** Use only an explicit product choice. OS settings and generic locale variables do not select it. */
export function resolveLanguage(env: NodeJS.ProcessEnv = process.env): Lang {
  return env.TORUS_LANG === "ja" ? "ja" : "en";
}

export function currentLanguage(): Lang {
  return language.getStore() ?? resolveLanguage();
}

export function withLanguage<T>(lang: Lang, fn: () => T): T {
  return language.run(lang, fn);
}

export function t(key: string, values: Values = {}): string {
  const lang = currentLanguage();
  const dict = dictionary(lang);
  const fallback = lang === "ja" ? dictionary("en") : dict;
  const supplied = Object.values(values).filter((v) => v !== undefined).join(" / ");
  const value = Object.hasOwn(dict, key) ? dict[key] : Object.hasOwn(fallback, key) ? fallback[key] :
    "Torus Code display text unavailable (" + key + ")" + (supplied ? ": " + supplied : "");
  const text = Array.isArray(value) ? value.join("\n") : value;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );
}
