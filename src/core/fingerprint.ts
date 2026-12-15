import crypto from "node:crypto";

/**
 * 指摘の指紋：同じ違反を、行が動いても見分けるための名前（ルールの ID と、空白をそろえたコードの断片から作る）。
 * 改ざんへの耐性は要らないが、弱いハッシュは使わない
 */

/**
 * 指紋の作り方の版。作り方を変えたら上げる。セッションの記録は版ごとに読み分ける
 * （古い指紋と今の指紋を比べると、既存の違反を新しいものと取り違えるため）
 */
export const FINGERPRINT_VERSION = 2;

/** 指紋の長さ（16進の文字数） */
const FINGERPRINT_LENGTH = 12;

/** ルールの ID とコードの断片から指紋を作る */
export function fingerprintOf(ruleId: string, text: string): string {
  return crypto
    .createHash("sha256")
    .update(ruleId + "\0" + text.replace(/\s+/g, " ").trim())
    .digest("hex")
    .slice(0, FINGERPRINT_LENGTH);
}
