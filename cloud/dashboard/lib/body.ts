// 本文を上限つきで読む（上限を超える本文を、全部メモリに載せない）。

export class BodyTooLargeError extends Error {
  readonly code = "BODY_TOO_LARGE";
}

/** 上限を超えたら BodyTooLargeError。ストリームを読み進めながら数える */
export async function readLimitedText(req: Request, maxBytes: number): Promise<string> {
  // torus-allow SEC-IV-001: 生の本文をバイト数の上限つきで読むだけの関数。中身はこのあと呼び出し側が lib/event.ts のスキーマで検証する
  const stream = req.body;
  if (stream === null) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new BodyTooLargeError(`body exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Content-Length ヘッダー。なければ・数でなければ null */
export function contentLengthOf(req: Request): number | null {
  const raw = req.headers.get("content-length");
  if (raw === null || !/^\d+$/.test(raw)) return null;
  return Number(raw);
}
