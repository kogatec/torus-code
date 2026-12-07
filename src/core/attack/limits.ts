/** 攻撃テストの上限（設計 §6.1）。値を変えるときは、README と設計書も合わせる */
export const ATTACK_LIMITS = {
  /** 1回の登録の上限 */
  maxTestsPerRound: 5,
  /** 有効な（waived でない）攻撃の総数 */
  maxActive: 50,
  /** テスト1本（ファイル1つ）の制限時間 */
  perTestTimeoutSec: 20,
  /** run 全体の制限時間 */
  totalTimeoutSec: 120,
  /** 1セッションのラウンド数 */
  maxRounds: 3,
  /** 修正を試みても demonstrated のままだった回数の打ち切り */
  maxFixRounds: 3,
} as const;

/**
 * 攻撃役を頼むまでの作業の回数（profile.yaml の attackEvery の既定値と上限）。作業とは、重要領域のファイルを
 * Edit・Write で変えた応答のこと。毎回頼むと攻撃役（1回 15〜30 分）が重いので、たまった新しいコードをまとめて攻撃させる
 */
export const ATTACK_EVERY = { default: 5, max: 100 } as const;

/** 同じ攻撃で止める回数（セッションごと）。既存の MAX_BLOCKS とは別 */
export const MAX_ATTACK_BLOCKS = 2;

/** 攻撃テストの置き場所（プロジェクトルートからの相対パス） */
export const ATTACK_TEST_DIR = ".torus/attacks/tests";
export const ATTACK_REGISTRY_FILE = ".torus/attacks/registry.json";

/** 登録できるテストの名前（slug は [a-z0-9-]{1,40}、python は _ ） */
export const TEST_NAME_PATTERNS = {
  js: /^[a-z0-9-]{1,40}\.test\.(ts|js|mjs)$/,
  py: /^[a-z0-9_]{1,40}_test\.py$/,
} as const;
