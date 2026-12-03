import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkUrl } from "./cloud-config.ts";

export type Plan = "oss" | "team";
/** 結果の出どころ。none=鍵か endpoint がない、remote=サーバーが答えた、cache=期限内のキャッシュ、fallback=答えを得られず oss */
export type Source = "none" | "remote" | "cache" | "fallback";
/** 表示用の文言ではなく理由コード。文言は呼び出し側（辞書）が持つ */
export type NoticeCode = "no_endpoint" | "invalid_endpoint" | "key_rejected" | "timeout" | "network_error" | "http_error" | "invalid_response";

export interface Entitlements {
  plan: Plan;
  features: string[];
  source: Source;
  notice?: NoticeCode;
  /** remote か cache のときだけ */
  expiresAt?: string;
}

export interface LicenseDeps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => Date;
  /** 通常は <root>/.torus/cache/license.json */
  cacheFile: string;
  /** 環境変数 TORUS_ENDPOINT の値。なければ null（cloud.json からは読まない） */
  endpoint: string | null;
  toolVersion: string;
  /** 既定は 3000 */
  timeoutMs?: number;
}

const OSS: Pick<Entitlements, "plan" | "features"> = { plan: "oss", features: [] };
const FEATURE_RE = /^[a-z0-9][a-z0-9:_.-]{0,99}$/;

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

interface Verified {
  plan: Plan;
  features: string[];
  expiresAt: string;
}

/** 応答かキャッシュの中身を検証する。形が違えば null */
function validateLicense(raw: unknown, now: Date): Verified | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.plan !== "oss" && r.plan !== "team") return null;
  if (!Array.isArray(r.features) || r.features.length > 100) return null;
  if (!r.features.every((f) => typeof f === "string" && FEATURE_RE.test(f))) return null;
  if (typeof r.expires_at !== "string") return null;
  const expires = Date.parse(r.expires_at);
  if (Number.isNaN(expires) || expires <= now.getTime()) return null;
  return { plan: r.plan, features: [...new Set(r.features as string[])], expiresAt: r.expires_at };
}

interface CacheFile {
  key_sha256: string;
  endpoint: string;
  fetched_at: string;
  plan: Plan;
  features: string[];
  expires_at: string;
}

/** 同じ鍵・同じ endpoint で、期限内のキャッシュだけを返す */
function readCache(file: string, keyHash: string, endpoint: string, now: Date): Verified | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (raw.key_sha256 !== keyHash || raw.endpoint !== endpoint) return null;
    return validateLicense(raw, now);
  } catch {
    return null;
  }
}

interface CacheWrite {
  file: string;
  keyHash: string;
  endpoint: string;
  now: Date;
  verified: Verified;
}

function writeCache({ file, keyHash, endpoint, now, verified }: CacheWrite): void {
  const body: CacheFile = {
    key_sha256: keyHash,
    endpoint,
    fetched_at: now.toISOString(),
    plan: verified.plan,
    features: verified.features,
    expires_at: verified.expiresAt,
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // キャッシュを書けなくても、権利の判定そのものは成り立つ
  }
}

function removeCache(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // 消せなくても、鍵が違えば読まれない
  }
}

/** サーバーに聞けなかったとき。期限内のキャッシュがあればそれ、なければ oss */
function fallback(deps: LicenseDeps, keyHash: string, endpoint: string, notice: NoticeCode): Entitlements {
  const cached = readCache(deps.cacheFile, keyHash, endpoint, deps.now());
  if (cached) return { plan: cached.plan, features: cached.features, source: "cache", notice, expiresAt: cached.expiresAt };
  return { ...OSS, source: "fallback", notice };
}

/**
 * 今使える権利を決める。例外は投げない。
 * 鍵がなければ oss。鍵と endpoint があれば POST {endpoint}/v1/license/verify（3 秒、再試行なし）。
 * 届かない・応答が不正なら期限内のキャッシュ、なければ oss
 */
export async function resolveEntitlements(deps: LicenseDeps): Promise<Entitlements> {
  const key = deps.env.TORUS_API_KEY;
  if (!key) return { ...OSS, source: "none" };
  if (!deps.endpoint) return { ...OSS, source: "none", notice: "no_endpoint" };
  // 鍵を送る先なので、決まり（https・認証情報なし・クエリなし）を守らない URL には送らない
  if (checkUrl(deps.endpoint) !== null) return { ...OSS, source: "none", notice: "invalid_endpoint" };
  const keyHash = sha256Hex(key);
  const endpoint = deps.endpoint.replace(/\/+$/, "");
  try {
    const res = await deps.fetch(`${endpoint}/v1/license/verify`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "User-Agent": `torus-code/${deps.toolVersion}`,
      },
      body: JSON.stringify({ tool_version: deps.toolVersion }),
      redirect: "manual",
      signal: AbortSignal.timeout(deps.timeoutMs ?? 3000),
    });
    if (res.status === 401 || res.status === 403) {
      removeCache(deps.cacheFile);
      return { ...OSS, source: "remote", notice: "key_rejected" };
    }
    if (res.status !== 200) return fallback(deps, keyHash, endpoint, "http_error");
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return fallback(deps, keyHash, endpoint, "invalid_response");
    }
    const verified = validateLicense(body, deps.now());
    if (!verified) return fallback(deps, keyHash, endpoint, "invalid_response");
    writeCache({ file: deps.cacheFile, keyHash, endpoint, now: deps.now(), verified });
    return { plan: verified.plan, features: verified.features, source: "remote", expiresAt: verified.expiresAt };
  } catch (err) {
    const name = (err as Error)?.name;
    return fallback(deps, keyHash, endpoint, name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error");
  }
}

export function hasFeature(entitlements: Entitlements, feature: string): boolean {
  return entitlements.features.includes(feature);
}

/** パックの権利名。pack.yaml の id から作る（例：pack:pro-fintech-web3） */
export function packFeature(packId: string): string {
  return `pack:${packId}`;
}
