// 外から来た JSON の値を、型を付ける前に確かめる小さな道具（ログインまわりの検証で共有する）。

export type JsonObject = Record<string, unknown>;

/** 配列でも null でもないオブジェクトか */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 文字列で、長さが上限以内で、形に合えばその値。そうでなければ null */
export function matchString(value: unknown, pattern: RegExp, maxLength: number): string | null {
  if (typeof value !== "string" || value.length > maxLength) return null;
  return pattern.test(value) ? value : null;
}

/** JSON として読む。読めなければ undefined（JSON の値に undefined はないので、読めた null と区別できる） */
export function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // 読めないことを呼び出し側に undefined で知らせる（呼び出し側が拒否する）
    return undefined;
  }
}
