/**
 * 外から来た値（JSON・YAML）の形を確かめる小さな道具。any を使わず、unknown を入口で確かめてから内側へ渡す
 */

/** 中身の形をまだ確かめていない対応表 */
export type PlainObject = Record<string, unknown>;

/** 対応表（null・配列ではないオブジェクト）か */
export function isPlain(v: unknown): v is PlainObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 対応表ならそのまま、そうでなければ空の対応表 */
export function asPlain(v: unknown): PlainObject {
  return isPlain(v) ? v : {};
}

/** 対応表ならそのまま、そうでなければ undefined（「書いていない」を残したいとき） */
export function plainOrUndefined(v: unknown): PlainObject | undefined {
  return isPlain(v) ? v : undefined;
}

/** 許す値のどれかか（設定の選択肢を確かめる） */
export function isOneOf<T extends string>(v: unknown, allowed: readonly T[]): v is T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v);
}

/** 文字列ならそのまま、そうでなければ undefined */
export function stringOrUndefined(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** 配列なら各要素を文字列にしたもの、そうでなければ undefined（「ない」と「空」を区別したいとき） */
export function stringListOrUndefined(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.map(String) : undefined;
}
