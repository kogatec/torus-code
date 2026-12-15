// ログインで使う Cookie の名前・属性・読み取り（純粋な関数）。
// https では名前に __Host- を付ける（Secure・Path=/・Domain なしが必須になり、サブドメインから上書きされない）。
// どれも HttpOnly（ページの JavaScript から読めない）と SameSite=Lax（GitHub から戻る GET には付き、他のサイトからの POST には付かない）。

export interface CookieNames {
  /** ログインの途中の state・PKCE の verifier・戻り先 */
  flow: string;
  /** Supabase Auth のアクセストークン（JWT） */
  access: string;
  /** Supabase Auth のリフレッシュトークン */
  refresh: string;
}

export interface CookieSpec {
  name: string;
  value: string;
  maxAgeSeconds: number;
}

/** Cookie に入れられない値。ヘッダーを壊したり（; や改行）、ブラウザーに捨てられたり（大きすぎる）する */
export class UnsafeCookieError extends Error {
  readonly code = "UNSAFE_COOKIE";
}

/** 値に使ってよい文字（RFC 6265 の cookie-octet のうち、英数字と ._~+/=- だけ。; , 空白 " \ と制御文字を含まない） */
const COOKIE_VALUE = /^[A-Za-z0-9._~+/=-]*$/;
/** 1つの Cookie（名前・値・属性）の大きさの上限。ブラウザーは 4096 バイトを超えると黙って捨てる */
export const MAX_COOKIE_BYTES = 4000;

/** Cookie の名前。https のときだけ __Host- を付ける（http の localhost では Secure を付けられないため） */
export function cookieNames(secure: boolean): CookieNames {
  const prefix = secure ? "__Host-" : "";
  return { flow: `${prefix}torus-oauth`, access: `${prefix}torus-access`, refresh: `${prefix}torus-refresh` };
}

/** Set-Cookie の値。Secure は https のときだけ（http の localhost では付けない）。使えない値なら UnsafeCookieError */
export function serializeCookie(spec: CookieSpec, secure: boolean): string {
  if (!COOKIE_VALUE.test(spec.value)) throw new UnsafeCookieError("cookie value contains characters that are not allowed");
  const maxAge = Math.max(0, Math.floor(spec.maxAgeSeconds));
  const parts = [`${spec.name}=${spec.value}`, "Path=/", `Max-Age=${maxAge}`, "HttpOnly", "SameSite=Lax"];
  if (secure) parts.push("Secure");
  const cookie = parts.join("; ");
  if (Buffer.byteLength(cookie, "utf8") > MAX_COOKIE_BYTES) throw new UnsafeCookieError("cookie is too large for browsers");
  return cookie;
}

/** その Cookie を消す Set-Cookie の値（同じ名前・属性で、空の値と Max-Age=0） */
export function expiredCookie(name: string, secure: boolean): string {
  return serializeCookie({ name, value: "", maxAgeSeconds: 0 }, secure);
}

/** Cookie ヘッダーを、名前から値への表にする。同じ名前が複数あれば最初のもの（パスの長いものが先に来る） */
export function parseCookieHeader(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    const name = eq < 0 ? "" : part.slice(0, eq).trim();
    if (name === "" || cookies.has(name)) continue;
    cookies.set(name, part.slice(eq + 1).trim());
  }
  return cookies;
}
