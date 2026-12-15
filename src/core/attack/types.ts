import type { Language } from "../paths.ts";

/** 重要領域のカテゴリ（areas.ts が判定する） */
export type AreaCategory = "auth" | "payment" | "external_api" | "db_write" | "crypto";
export const AREA_CATEGORIES: readonly AreaCategory[] = ["auth", "payment", "external_api", "db_write", "crypto"];

/** 見つけた手口の分類（領域のカテゴリ＋ race・replay・other） */
export type AttackCategory = AreaCategory | "race" | "replay" | "other";
export const ATTACK_CATEGORIES: readonly AttackCategory[] = [...AREA_CATEGORIES, "race", "replay", "other"];

/** mode：終了時に攻撃役を頼む条件（profile.yaml の attackMode） */
export type AttackMode = "auto" | "enabled" | "off";
export const ATTACK_MODES: readonly AttackMode[] = ["auto", "enabled", "off"];

export interface AreaHit {
  file: string;
  category: AreaCategory;
  via: "path" | "line";
  line?: number;
  text?: string;
}

export type AttackStatus = "registered" | "demonstrated" | "fixed" | "inconclusive" | "waived";

/** 判定できなかった理由（辞書のキー attack.reason.<code> に対応する） */
export type InconclusiveReason =
  | "baseline-failed"
  | "no-tests"
  | "load-error"
  | "non-assertion"
  | "timeout"
  | "no-runner"
  | "tampered"
  | "budget"
  | "never-failed"
  | "runner-unsupported"
  | "abnormal-exit"
  | "incomplete-report"
  | "skipped-attack"
  | "test-modified"
  | "no-sandbox"
  | "replaced-never-failed";

export type RunOutcome = "exploited" | "defended" | "inconclusive";

export interface AttackEntry {
  id: string;
  title: string;
  category: AttackCategory;
  language: Language;
  testFile: string;
  targets: string[];
  scenario: string;
  fix: string;
  status: AttackStatus;
  /** 修正を試みて demonstrated のままだった回数 */
  rounds: number;
  regressed: boolean;
  /** 実証されたことがある（または修正済みだった）のに、今は判定できない。次に防御されれば fixed に戻す */
  wasDemonstrated?: boolean;
  /**
   * 実証済みで未修正の攻撃を置き換えたあと、新しいテストがまだ一度も破れていない。防御されても fixed にしない
   * （通るだけのテストへの差し替えで、実証された穴を消せないように）。破れたら外す
   */
  unprovenReplacement?: boolean;
  /** 登録したときのテストの sha256。run で食い違えば test-modified（作り直すときは record --replace） */
  testSha256?: string;
  createdAt: string;
  lastRun: { at: string; outcome: RunOutcome; reason: InconclusiveReason | null; ms: number } | null;
  waived: { reason: string; at: string } | null;
}

export interface Registry {
  version: 1;
  nextId: number;
  attacks: AttackEntry[];
}
