// API キー: `torus_<prefix 8桁hex>_<秘密 48桁hex>`。保存するのは prefix と sha256 だけ。
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const KEY_RE = /^torus_([0-9a-f]{8})_[0-9a-f]{48}$/;

export interface GeneratedKey {
  /** 利用者に1度だけ見せる。保存しない */
  token: string;
  prefix: string;
  hash: string;
}

export function hashKey(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 暗号用乱数で鍵を作る */
export function generateApiKey(): GeneratedKey {
  const prefix = randomBytes(4).toString("hex");
  const token = `torus_${prefix}_${randomBytes(24).toString("hex")}`;
  return { token, prefix, hash: hashKey(token) };
}

/** `Authorization: Bearer <token>` から鍵を取り出す。形が違えば null */
export function parseBearer(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer ([^\s]+)$/.exec(header);
  if (!m || !KEY_RE.test(m[1])) return null;
  return m[1];
}

export function prefixOf(token: string): string | null {
  const m = KEY_RE.exec(token);
  return m ? m[1] : null;
}

/** 保存してあるハッシュと、定数時間で比べる */
export function keyMatches(token: string, storedHash: string): boolean {
  const a = Buffer.from(hashKey(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
