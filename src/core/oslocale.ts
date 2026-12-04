import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./paths.ts";

/** 読んだ OS の言語を覚えておく時間。フックは何度も呼ばれるので、毎回 OS には聞かない */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** defaults の応答を待つ上限 */
const DEFAULTS_TIMEOUT_MS = 1000;
const DEFAULTS_BIN = "/usr/bin/defaults";
/** macOS の「言語と地域」の設定が入るファイル（ホームからの道筋）。これが新しくなったら、覚えた値を使わずに読み直す */
const MAC_GLOBAL_PREFS = path.join("Library", "Preferences", ".GlobalPreferences.plist");

/** OS の言語を読むときに使うもの。テストで差し替える */
export interface OsLocaleDeps {
  platform: NodeJS.Platform;
  home: string;
  now: number;
  /** 実行ファイルを引数の配列で実行し、標準出力を返す。失敗なら null */
  run: (file: string, args: string[]) => string | null;
  /** Intl が決めた既定のロケール（Windows は OS の表示言語、Linux は環境変数から） */
  intl: () => string | null;
}

interface CachedLocale {
  locale: string | null;
  checkedAt: number;
}

function runQuiet(file: string, args: string[]): string | null {
  try {
    return execFileSync(file, args, { encoding: "utf8", timeout: DEFAULTS_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    // 読めないときは、呼び出し側が次の手段（AppleLocale・Intl・既定）に移る
    return null;
  }
}

function intlLocale(): string | null {
  return Intl.DateTimeFormat().resolvedOptions().locale || null;
}

/** `defaults read -g AppleLanguages` の出力（例：( "ja-JP", "en-JP" )）から、一番上の言語を取り出す */
export function firstAppleLanguage(output: string | null): string | null {
  if (!output) return null;
  const first = /^\s*\(\s*"?([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*)"?/.exec(output);
  return first ? first[1] : null;
}

/** macOS：「言語と地域」の一番上の言語。なければ地域（AppleLocale）、それもなければ Intl */
function macLocale(deps: OsLocaleDeps): string | null {
  const language = firstAppleLanguage(deps.run(DEFAULTS_BIN, ["read", "-g", "AppleLanguages"]));
  if (language) return language;
  const locale = deps.run(DEFAULTS_BIN, ["read", "-g", "AppleLocale"])?.trim();
  return locale || deps.intl();
}

function detect(deps: OsLocaleDeps): string | null {
  return deps.platform === "darwin" ? macLocale(deps) : deps.intl();
}

function cacheFile(home: string): string {
  return path.join(home, ".torus-code", "os-locale.json");
}

function readCache(file: string): CachedLocale | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // まだない・壊れている：読み直して書き直す
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const { locale, checkedAt } = raw as Record<string, unknown>;
  if (typeof checkedAt !== "number") return null;
  if (locale !== null && typeof locale !== "string") return null;
  return { locale, checkedAt };
}

/** macOS の言語の設定ファイルの更新時刻。読めなければ null */
function macPrefsChangedAt(home: string): number | null {
  try {
    return fs.statSync(path.join(home, MAC_GLOBAL_PREFS)).mtimeMs;
  } catch {
    return null;
  }
}

/** 覚えた値がまだ使えるか：1日以内で、macOS では言語の設定がそのあと変わっていないこと */
function isFresh(cached: CachedLocale, deps: OsLocaleDeps): boolean {
  const age = deps.now - cached.checkedAt;
  if (age < 0 || age > CACHE_TTL_MS) return false;
  if (deps.platform !== "darwin") return true;
  const changedAt = macPrefsChangedAt(deps.home);
  return changedAt === null || changedAt <= cached.checkedAt;
}

/**
 * OS の表示言語（例：ja-JP）。macOS は「言語と地域」の設定、ほか（Windows など）は Intl が決めたロケール。
 * 読めなければ null。フックで何度も呼ばれるので、結果はホームの ~/.torus-code/os-locale.json に1日覚えておく
 */
export function readOsLocale(partial: Partial<OsLocaleDeps> = {}): string | null {
  const deps: OsLocaleDeps = {
    platform: process.platform,
    home: os.homedir(),
    now: Date.now(),
    run: runQuiet,
    intl: intlLocale,
    ...partial,
  };
  const file = cacheFile(deps.home);
  const cached = readCache(file);
  if (cached && isFresh(cached, deps)) return cached.locale;
  const locale = detect(deps);
  try {
    writeFileAtomic(file, JSON.stringify({ locale, checkedAt: deps.now }) + "\n");
  } catch (err) {
    // 覚えられなくても言語は決まっているので続ける（次はまた OS に聞く）。フックの出力を汚さないよう、知らせは標準エラーに1行だけ
    process.stderr.write(`torus: could not cache the OS language (${(err as NodeJS.ErrnoException).code ?? "error"})\n`);
  }
  return locale;
}
