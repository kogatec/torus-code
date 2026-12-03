import fs from "node:fs";
import path from "node:path";
import { t } from "./i18n.ts";

/** 約束（cloud/contracts/README.md）にある、送るイベントの種類 */
export const EVENT_TYPES = ["audit.completed", "check.completed"] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export const WEBHOOK_FORMATS = ["json", "slack"] as const;
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number];

export interface WebhookConfig {
  /** Webhook の URL が入っている環境変数の名前（URL そのものはファイルに書かない） */
  urlEnv: string;
  format: WebhookFormat;
  events: EventType[];
}
/** コミットされる設定。鍵を付けて送る先（endpoint）は、PR で書き換えられないよう環境変数 TORUS_ENDPOINT だけから読む */
export interface CloudConfig {
  webhooks: WebhookConfig[];
}

/** 設定の誤りの種類。表示の文言は辞書の cloud.config.<code> にある */
export const CONFIG_ERROR_CODES = [
  "unreadable",
  "invalid_json",
  "not_object",
  "unknown_key",
  "endpoint_moved",
  "invalid_type",
  "unknown_format",
  "unknown_event",
  "invalid_env_name",
] as const;
export type ConfigErrorCode = (typeof CONFIG_ERROR_CODES)[number];

/** 設定の誤り。path は JSON の中の場所、detail は invalid_json の行と列だけ（ファイルの断片は秘密を含みうるので出さない） */
export interface ConfigError {
  code: ConfigErrorCode;
  path: string;
  detail?: string;
}
export type CloudConfigResult =
  | { kind: "absent" }
  | { kind: "ok"; config: CloudConfig }
  | { kind: "invalid"; errors: ConfigError[] };

export function cloudConfigPath(root: string): string {
  return path.join(root, ".torus", "cloud.json");
}

/** 設定の誤りを、今の言語の文にする */
export function describeConfigError(error: ConfigError): string {
  return t(`cloud.config.${error.code}`, { path: error.path, detail: error.detail ?? "" });
}

/**
 * 鍵や署名を付けて送る先の URL の決まり：https のみ（localhost・127.0.0.1 の http は可）、認証情報・クエリ・フラグメントなし。
 * 守れていれば null、違えば理由コード
 */
export function checkUrl(value: string): "invalid" | "scheme" | "credentials" | "query" | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "invalid";
  }
  if (url.username !== "" || url.password !== "") return "credentials";
  // 空のクエリ・フラグメント（末尾の ? や #）も URL オブジェクトでは消えるので、元の文字列で見る
  if (value.includes("?") || value.includes("#")) return "query";
  const local = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !local) return "scheme";
  return null;
}

export type EndpointResult = { kind: "none" } | { kind: "ok"; endpoint: string } | { kind: "invalid"; reason: NonNullable<ReturnType<typeof checkUrl>> };

/** TORUS_ENDPOINT だけから読む（末尾の / は落とす） */
export function readEndpoint(env: Record<string, string | undefined>): EndpointResult {
  const raw = env.TORUS_ENDPOINT?.trim();
  if (!raw) return { kind: "none" };
  const problem = checkUrl(raw);
  return problem ? { kind: "invalid", reason: problem } : { kind: "ok", endpoint: raw.replace(/\/+$/, "") };
}

const ENV_NAME_RE = /^TORUS_[A-Z0-9_]+$/;
const RESERVED_ENV_NAMES = ["TORUS_API_KEY", "TORUS_ENDPOINT", "TORUS_WEBHOOK_SECRET"];
const WEBHOOK_KEYS = ["url_env", "format", "events"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseWebhook(raw: unknown, at: string, errors: ConfigError[]): WebhookConfig | null {
  if (!isRecord(raw)) {
    errors.push({ code: "invalid_type", path: at });
    return null;
  }
  const before = errors.length;
  for (const key of Object.keys(raw)) {
    if (!WEBHOOK_KEYS.includes(key)) errors.push({ code: "unknown_key", path: `${at}.${key}` });
  }
  const urlEnv = raw.url_env;
  if (typeof urlEnv !== "string") {
    errors.push({ code: "invalid_type", path: `${at}.url_env` });
  } else if (!ENV_NAME_RE.test(urlEnv) || RESERVED_ENV_NAMES.includes(urlEnv)) {
    // 秘密を指す名前や、無関係な環境変数を指す名前は、コミットされるファイルに書かせない
    errors.push({ code: "invalid_env_name", path: `${at}.url_env` });
  }
  const format = raw.format;
  if (typeof format !== "string") {
    errors.push({ code: "invalid_type", path: `${at}.format` });
  } else if (!(WEBHOOK_FORMATS as readonly string[]).includes(format)) {
    errors.push({ code: "unknown_format", path: `${at}.format` });
  }
  const events: EventType[] = [];
  if (!Array.isArray(raw.events) || raw.events.length === 0) {
    errors.push({ code: "invalid_type", path: `${at}.events` });
  } else {
    raw.events.forEach((e, i) => {
      if (typeof e === "string" && (EVENT_TYPES as readonly string[]).includes(e)) {
        if (!events.includes(e as EventType)) events.push(e as EventType);
      } else {
        errors.push({ code: "unknown_event", path: `${at}.events[${i}]` });
      }
    });
  }
  if (errors.length > before) return null;
  return { urlEnv: urlEnv as string, format: format as WebhookFormat, events };
}

/** JSON.parse のエラーから、行と列だけを取り出す（文そのものは、ファイルの断片を含みうるので出さない） */
function jsonErrorLocation(text: string, err: Error): string | undefined {
  const lineCol = /line (\d+) column (\d+)/.exec(err.message);
  if (lineCol) return `${lineCol[1]}:${lineCol[2]}`;
  const position = /position (\d+)/.exec(err.message);
  if (!position) return undefined;
  const before = text.slice(0, Number(position[1]));
  const line = before.split("\n").length;
  return `${line}:${before.length - before.lastIndexOf("\n")}`;
}

/** cloud.json の中身（文字列）を検証して、型付きの設定にする */
export function parseCloudConfig(text: string): CloudConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { kind: "invalid", errors: [{ code: "invalid_json", path: "", detail: jsonErrorLocation(text, err as Error) ?? "?" }] };
  }
  if (!isRecord(raw)) return { kind: "invalid", errors: [{ code: "not_object", path: "" }] };
  const errors: ConfigError[] = [];
  for (const key of Object.keys(raw)) {
    if (key === "endpoint") errors.push({ code: "endpoint_moved", path: key });
    else if (key !== "webhooks") errors.push({ code: "unknown_key", path: key });
  }
  const webhooks: WebhookConfig[] = [];
  if (raw.webhooks !== undefined) {
    if (!Array.isArray(raw.webhooks)) {
      errors.push({ code: "invalid_type", path: "webhooks" });
    } else {
      raw.webhooks.forEach((w, i) => {
        const parsed = parseWebhook(w, `webhooks[${i}]`, errors);
        if (parsed) webhooks.push(parsed);
      });
    }
  }
  if (errors.length > 0) return { kind: "invalid", errors };
  return { kind: "ok", config: { webhooks } };
}

/** root/.torus/cloud.json を読む。ファイルがなければ「設定なし」。例外は投げない */
export function loadCloudConfig(root: string): CloudConfigResult {
  return loadCloudConfigFile(cloudConfigPath(root));
}

/** 場所を指定して読む（--torus-dir で設定の置き場所を変えているとき） */
export function loadCloudConfigFile(file: string): CloudConfigResult {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "invalid", errors: [{ code: "unreadable", path: "" }] };
  }
  return parseCloudConfig(text);
}
