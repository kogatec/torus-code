import fs from "node:fs";
import YAML from "yaml";
import { t, type Lang } from "./i18n.ts";
import { writeFileAtomic } from "./paths.ts";
import { ATTACK_MODES, type AttackMode } from "./attack/types.ts";
import { asPlain, isOneOf, isPlain, stringListOrUndefined } from "./shape.ts";

export type Phase = "production" | "prototype";
export type ReviewMode = "auto" | "off" | "always";

export interface Profile {
  version: 1;
  primary: string;
  secondary: { pack: string; weight: number }[];
  phase: Phase;
  review: ReviewMode;
  /** 利用者と AI に見せる文言の言語。省略すると自動で決める（TORUS_LANG・ロケール・既定の en） */
  lang?: Lang;
  /** 終了時に攻撃役（torus-attacker）を頼む条件。省略すると auto（重要領域に当たったときだけ） */
  attackMode?: AttackMode;
  overrides: {
    /** default / advisory の原則だけ無効にできる */
    disable: string[];
    /** パスごとに無効にする原則 */
    paths: Record<string, { disable: string[] }>;
  };
  /** すべての検査から外すパス */
  exclude_paths: string[];
}

export function defaultProfile(primary: string, secondary: { pack: string; weight: number }[] = []): Profile {
  return {
    version: 1,
    primary,
    secondary,
    phase: "production",
    review: "auto",
    overrides: { disable: [], paths: {} },
    exclude_paths: [],
  };
}

function fail(msg: string): never {
  throw new Error(t("profile.err.prefix", { message: msg }));
}

const PHASES: readonly Phase[] = ["production", "prototype"];
const REVIEW_MODES: readonly ReviewMode[] = ["auto", "off", "always"];
const LANGS: readonly Lang[] = ["ja", "en"];
/** 副スタイルの重みを書かなかったときの値 */
const DEFAULT_WEIGHT = 0.5;

/** 副スタイルの1件（"pack" だけの短い書き方と、{ pack, weight } の書き方） */
function parseSecondary(s: unknown): { pack: string; weight: number } {
  if (typeof s === "string") return { pack: s, weight: DEFAULT_WEIGHT };
  if (!isPlain(s) || typeof s.pack !== "string") fail(t("profile.err.secondaryPack"));
  const weight = s.weight === undefined ? DEFAULT_WEIGHT : Number(s.weight);
  if (!(weight > 0 && weight < 1)) fail(t("profile.err.weight", { pack: s.pack }));
  return { pack: s.pack, weight };
}

/** overrides.paths（glob ごとに無効にする原則） */
function parsePathOverrides(v: unknown): Record<string, { disable: string[] }> {
  const paths: Record<string, { disable: string[] }> = {};
  for (const [glob, entry] of Object.entries(asPlain(v))) {
    paths[glob] = { disable: stringListOrUndefined(asPlain(entry).disable) ?? [] };
  }
  return paths;
}

/** profile.yaml の中身を確かめて読む。形が違えば、どこが違うかを書いたエラーを投げる */
export function parseProfile(text: string): Profile {
  const raw = asPlain(YAML.parse(text));
  if (typeof raw.primary !== "string" || !raw.primary) fail(t("profile.err.primary"));
  const secondary = (Array.isArray(raw.secondary) ? raw.secondary : []).map(parseSecondary);
  const phase = raw.phase ?? "production";
  if (!isOneOf(phase, PHASES)) fail(t("profile.err.phase", { value: String(phase) }));
  const review = raw.review ?? "auto";
  if (!isOneOf(review, REVIEW_MODES)) fail(t("profile.err.review", { value: String(review) }));
  const lang = raw.lang;
  if (lang !== undefined && !isOneOf(lang, LANGS)) fail(t("profile.err.lang", { value: String(lang) }));
  const attackMode = raw.attackMode;
  if (attackMode !== undefined && !isOneOf(attackMode, ATTACK_MODES)) fail(t("profile.err.attackMode", { value: String(attackMode) }));
  const overrides = asPlain(raw.overrides);
  const paths = parsePathOverrides(overrides.paths);
  return {
    version: 1,
    primary: raw.primary,
    secondary,
    phase,
    review,
    ...(lang ? { lang } : {}),
    ...(attackMode ? { attackMode } : {}),
    overrides: {
      disable: stringListOrUndefined(overrides.disable) ?? [],
      paths,
    },
    exclude_paths: stringListOrUndefined(raw.exclude_paths) ?? [],
  };
}

export function readProfile(file: string): Profile {
  return parseProfile(fs.readFileSync(file, "utf8"));
}


/** 見出しのコメント。辞書が壊れていてもキー名が YAML に混ざらないよう、「#」で始まるときだけ使い、改行で終える */
function headerComment(header: string): string {
  if (!header.startsWith("#")) return "";
  return header.endsWith("\n") ? header : `${header}\n`;
}

/** 設定を、見出しのコメント付きで書き出す（途中で壊れないよう、一時ファイルから置き換える） */
export function writeProfile(file: string, profile: Profile): void {
  writeFileAtomic(file, headerComment(t("profile.header")) + YAML.stringify(profile));
}
