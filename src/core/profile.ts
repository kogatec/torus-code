import fs from "node:fs";
import YAML from "yaml";
import { t, type Lang } from "./i18n.ts";
import { writeFileAtomic } from "./paths.ts";
import { ATTACK_EVERY } from "./attack/limits.ts";
import { ATTACK_MODES, type AttackMode } from "./attack/types.ts";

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
  /** 攻撃役を頼むまでの作業の回数（1〜100）。省略すると 5 */
  attackEvery?: number;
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

/** attackEvery として使える値か（1 から上限までの整数） */
function isAttackEvery(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= ATTACK_EVERY.max;
}

/** profile.yaml の中身を読み、型と値を確かめる */
export function parseProfile(text: string): Profile {
  const raw = (YAML.parse(text) ?? {}) as Record<string, any>;
  if (typeof raw.primary !== "string" || !raw.primary) fail(t("profile.err.primary"));
  const secondary = (Array.isArray(raw.secondary) ? raw.secondary : []).map((s: any) => {
    if (typeof s === "string") return { pack: s, weight: 0.5 };
    if (!s || typeof s.pack !== "string") fail(t("profile.err.secondaryPack"));
    const weight = s.weight === undefined ? 0.5 : Number(s.weight);
    if (!(weight > 0 && weight < 1)) fail(t("profile.err.weight", { pack: s.pack }));
    return { pack: s.pack, weight };
  });
  const phase = raw.phase ?? "production";
  if (phase !== "production" && phase !== "prototype") fail(t("profile.err.phase", { value: String(phase) }));
  const review = raw.review ?? "auto";
  if (!["auto", "off", "always"].includes(review)) fail(t("profile.err.review", { value: String(review) }));
  if (raw.lang !== undefined && raw.lang !== "ja" && raw.lang !== "en") fail(t("profile.err.lang", { value: String(raw.lang) }));
  const lang: Lang | undefined = raw.lang;
  if (raw.attackMode !== undefined && !ATTACK_MODES.includes(raw.attackMode)) fail(t("profile.err.attackMode", { value: String(raw.attackMode) }));
  const attackMode: AttackMode | undefined = raw.attackMode;
  const attackEvery = raw.attackEvery;
  if (attackEvery !== undefined && !isAttackEvery(attackEvery)) {
    fail(t("profile.err.attackEvery", { value: String(attackEvery), max: ATTACK_EVERY.max }));
  }
  const overrides = raw.overrides ?? {};
  const paths: Record<string, { disable: string[] }> = {};
  for (const [glob, v] of Object.entries((overrides.paths ?? {}) as Record<string, any>)) {
    paths[glob] = { disable: Array.isArray(v?.disable) ? v.disable.map(String) : [] };
  }
  return {
    version: 1,
    primary: raw.primary,
    secondary,
    phase,
    review,
    ...(lang ? { lang } : {}),
    ...(attackMode ? { attackMode } : {}),
    ...(attackEvery !== undefined ? { attackEvery: attackEvery as number } : {}),
    overrides: {
      disable: Array.isArray(overrides.disable) ? overrides.disable.map(String) : [],
      paths,
    },
    exclude_paths: Array.isArray(raw.exclude_paths) ? raw.exclude_paths.map(String) : [],
  };
}

export function readProfile(file: string): Profile {
  return parseProfile(fs.readFileSync(file, "utf8"));
}


export function writeProfile(file: string, profile: Profile): void {
  // 辞書が壊れていてもキー名が YAML に混ざらないよう、見出しは「#」で始まり改行で終わるときだけ使う
  const header = t("profile.header");
  const comment = header.startsWith("#") ? (header.endsWith("\n") ? header : `${header}\n`) : "";
  writeFileAtomic(file, comment + YAML.stringify(profile));
}
