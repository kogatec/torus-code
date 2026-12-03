import crypto from "node:crypto";
import path from "node:path";
import type { CheckResult } from "./checker.ts";
import { checkUrl, readEndpoint, type CloudConfig, type EventType } from "./cloud-config.ts";
import { git } from "./git.ts";

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface GitInfo {
  originUrl: string | null;
  branch: string | null;
  commit: string | null;
}

export interface TorusEvent {
  schema: "torus.event.v1";
  event_id: string;
  type: EventType;
  occurred_at: string;
  project: { id: string; name: string; repo: string | null; branch: string | null; commit: string | null };
  tool: { name: "torus-code"; version: string };
  summary: {
    total: number;
    blocking: number;
    by_principle: Record<string, number>;
    waived: number;
    invalid_allows: number;
    delta_total: number | null;
  };
  allows: { principle: string; rule_id: string; file: string; line: number; reason: string | null }[];
}

const MAX_ALLOWS = 1000;
const PRINCIPLE_RE = /^[A-Z0-9-]{3,40}$/;

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/** origin の URL（https・ssh・scp 形式）を host/owner/name の小文字に直す。認証情報・scheme・ポート・.git は捨てる。URL でなければ null */
function splitOrigin(originUrl: string): { host: string; repoPath: string } | null {
  const trimmed = originUrl.trim();
  let host: string;
  let pathPart: string;
  const scp = /^[^/@:\s]+@([^/:\s]+):(?!\/\/)(.+)$/.exec(trimmed);
  if (scp) {
    [host, pathPart] = [scp[1], scp[2]];
  } else {
    try {
      const url = new URL(trimmed);
      if (url.hostname === "") return null;
      [host, pathPart] = [url.hostname, url.pathname];
    } catch {
      return null;
    }
  }
  const repoPath = pathPart.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  if (repoPath === "") return null;
  return { host: host.toLowerCase(), repoPath };
}

export function normalizeOrigin(originUrl: string): string | null {
  const parts = splitOrigin(originUrl);
  return parts ? `${parts.host}/${parts.repoPath}`.toLowerCase() : null;
}

/** project.id：origin があればその正規化の sha256、なければルートの絶対パスの sha256 */
export function projectId(root: string, originUrl: string | null): string {
  const normalized = originUrl === null ? null : normalizeOrigin(originUrl);
  return sha256Hex(normalized ?? path.resolve(root));
}

/** github.com のときだけ owner/name（大文字小文字は元のまま） */
export function githubRepo(originUrl: string | null): string | null {
  if (originUrl === null) return null;
  const parts = splitOrigin(originUrl);
  if (!parts || parts.host !== "github.com") return null;
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(parts.repoPath) ? parts.repoPath : null;
}

/** git から origin・ブランチ・コミットを読む。git の外や失敗では null を入れる（例外は投げない） */
export function readGitInfo(root: string): GitInfo {
  const run = (args: string[]): string | null => {
    const r = git(root, args);
    const out = r.status === 0 && typeof r.stdout === "string" ? r.stdout.trim() : "";
    return out === "" ? null : out;
  };
  const commit = run(["rev-parse", "HEAD"]);
  return {
    originUrl: run(["config", "--get", "remote.origin.url"]),
    branch: run(["branch", "--show-current"]),
    commit: commit !== null && /^[0-9a-f]{40,64}$/.test(commit) ? commit : null,
  };
}

function relativeFile(root: string, file: string): string {
  const rel = path.isAbsolute(file) ? path.relative(root, file) : file;
  return rel.split(path.sep).join("/").replace(/\\/g, "/");
}

export interface BuildEventInput {
  type: EventType;
  root: string;
  result: Pick<CheckResult, "findings" | "waived" | "invalidAllows">;
  /** audit.completed のとき、前回からの全体の増減。わからなければ null */
  deltaTotal: number | null;
  toolVersion: string;
  git: GitInfo;
  now?: Date;
  eventId?: string;
}

/** 検査の結果から torus.event.v1 を作る。ソースコードや指摘の本文は入れない */
export function buildEvent(input: BuildEventInput): TorusEvent {
  const { result, root } = input;
  const principleOf = (id: string) => (PRINCIPLE_RE.test(id) ? id : "UNKNOWN");
  const byPrinciple: Record<string, number> = {};
  for (const f of result.findings) {
    const id = principleOf(f.principle);
    byPrinciple[id] = (byPrinciple[id] ?? 0) + 1;
  }
  const allows: TorusEvent["allows"] = [
    ...result.waived.map((w) => ({
      principle: principleOf(w.finding.principle),
      rule_id: w.finding.ruleId.slice(0, 200),
      file: relativeFile(root, w.finding.file).slice(0, 1000),
      line: Math.max(1, w.finding.line),
      reason: w.reason.slice(0, 2000),
    })),
    ...result.invalidAllows.map((f) => ({
      principle: principleOf(f.principle),
      rule_id: f.ruleId.slice(0, 200),
      file: relativeFile(root, f.file).slice(0, 1000),
      line: Math.max(1, f.line),
      reason: null,
    })),
  ].slice(0, MAX_ALLOWS);
  const repo = githubRepo(input.git.originUrl);
  const name = (repo ? repo.split("/")[1] : path.basename(path.resolve(root))) || "project";
  return {
    schema: "torus.event.v1",
    event_id: input.eventId ?? crypto.randomUUID(),
    type: input.type,
    occurred_at: (input.now ?? new Date()).toISOString(),
    project: {
      id: projectId(root, input.git.originUrl),
      name: name.slice(0, 200),
      repo,
      branch: input.git.branch?.slice(0, 255) ?? null,
      commit: input.git.commit,
    },
    tool: { name: "torus-code", version: input.toolVersion.slice(0, 50) },
    summary: {
      total: result.findings.length,
      blocking: result.findings.filter((f) => f.blocking).length,
      by_principle: byPrinciple,
      waived: result.waived.length,
      invalid_allows: result.invalidAllows.length,
      delta_total: input.type === "audit.completed" ? input.deltaTotal : null,
    },
    allows,
  };
}

/** 検査が最後まで動いたか。errors があるときの「指摘なし」は確かめられていないので、送らない判断の材料にする */
export function isCompleteRun(result: Pick<CheckResult, "errors">): boolean {
  return result.errors.length === 0;
}

// --- Slack ---

/** Slack の mrkdwn で特別な意味を持つ文字を逃がす */
function slackEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Slack 用の本文。文言は t(key, vars) で引く。使うキー：
 * cloud.slack.title.audit / cloud.slack.title.check（{project}）、
 * cloud.slack.counts（{total} {blocking} {waived} {invalid}）、
 * cloud.slack.delta（{delta}、符号つき）、cloud.slack.top（{list}、「ID 件数」をカンマで並べたもの）
 */
export function buildSlackBody(event: TorusEvent, t: Translate): { text: string } {
  const s = event.summary;
  const lines = [
    `*${slackEscape(t(event.type === "audit.completed" ? "cloud.slack.title.audit" : "cloud.slack.title.check", { project: event.project.repo ?? event.project.name }))}*`,
    slackEscape(t("cloud.slack.counts", { total: s.total, blocking: s.blocking, waived: s.waived, invalid: s.invalid_allows })),
  ];
  if (s.delta_total !== null) {
    lines.push(slackEscape(t("cloud.slack.delta", { delta: s.delta_total > 0 ? `+${s.delta_total}` : String(s.delta_total) })));
  }
  const top = Object.entries(s.by_principle)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([id, n]) => `${id} ${n}`);
  if (top.length > 0) lines.push(slackEscape(t("cloud.slack.top", { list: top.join(", ") })));
  const where = [event.project.branch, event.project.commit?.slice(0, 7)].filter((v) => v);
  if (where.length > 0) lines.push(slackEscape(where.join(" @ ")));
  return { text: lines.join("\n") };
}

// --- 送信 ---

export type OutcomeStatus = "sent" | "duplicate" | "skipped" | "failed";
export type OutcomeReason =
  | "url_env_unset"
  | "invalid_url"
  | "timeout"
  | "network_error"
  | "http_error"
  | "redirect"
  | "plan_not_included"
  | "key_rejected"
  | "rejected";
export interface SendOutcome {
  /** 送り先の名前：webhook は url_env の名前（URL そのものは入れない）、Torus Cloud は "cloud" */
  target: string;
  status: OutcomeStatus;
  attempts: number;
  httpStatus?: number;
  reason?: OutcomeReason;
}

export interface SendDeps {
  /** TORUS_API_KEY・TORUS_ENDPOINT・TORUS_WEBHOOK_SECRET と、webhook の URL が入った変数 */
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  toolVersion: string;
  t: Translate;
  /** テストで待ちを飛ばすため。既定は setTimeout */
  sleep?: (ms: number) => Promise<void>;
  /** 0 以上 1 未満。既定は Math.random */
  random?: () => number;
  /** 既定は 5000 */
  timeoutMs?: number;
  /** 合計の試行回数（最初の 1 回を含む）。既定は 3 */
  maxAttempts?: number;
  /** 1 回目の再試行までの待ち（ミリ秒）。既定は 500 */
  baseDelayMs?: number;
}

const RETRY_AFTER_CAP_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const HTTP_OK_MIN = 200;
const HTTP_REDIRECT_MIN = 300;
const HTTP_ERROR_MIN = 400;
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_DUPLICATE = 200;
const RETRYABLE_STATUSES = [408, 429];
/** 接続できなかった（要求は相手に届いていない）ことを示すエラーコード */
const NOT_CONNECTED_CODES = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"];
const REASON_BY_STATUS: Record<number, OutcomeReason> = {
  400: "rejected",
  401: "key_rejected",
  402: "plan_not_included",
  403: "key_rejected",
};

function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.includes(status) || status >= HTTP_SERVER_ERROR_MIN;
}

function retryAfterMs(res: Response): number | null {
  const seconds = Number(res.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, RETRY_AFTER_CAP_MS) : null;
}

interface Delivery {
  target: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  /** 200 を「すでに保存済み」として扱うか（Torus Cloud） */
  duplicateOn200: boolean;
  /** 要求が届いたかもしれない失敗（タイムアウト・5xx など）でも送り直すか。Idempotency-Key を見ない相手（Slack）は false */
  retryAmbiguous: boolean;
}

function failureReason(err: unknown): { reason: OutcomeReason; notConnected: boolean } {
  const name = (err as Error)?.name;
  if (name === "TimeoutError" || name === "AbortError") return { reason: "timeout", notConnected: false };
  const code = (err as { cause?: { code?: string } })?.cause?.code;
  return { reason: "network_error", notConnected: code !== undefined && NOT_CONNECTED_CODES.includes(code) };
}

/**
 * 1 つの送り先へ送る。再試行するのは、ネットワークの失敗・5xx・408・429 だけ（待ちは指数的に伸ばし、ジッターを加える）。
 * Slack のように冪等キーを見ない相手には、接続できなかった失敗だけ。リダイレクトは辿らず、送り直さない失敗にする
 */
async function post(delivery: Delivery, deps: SendDeps): Promise<SendOutcome> {
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = deps.random ?? Math.random;
  const base = deps.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  let last: SendOutcome = { target: delivery.target, status: "failed", attempts: 0, reason: "network_error" };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let wait: number | null = null;
    let mayRetry: boolean;
    try {
      const res = await deps.fetch(delivery.url, {
        method: "POST",
        headers: delivery.headers,
        body: delivery.body,
        redirect: "manual",
        signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      // torus-allow RES-ERR-010: 本文は使わない。閉じるのに失敗しても、送信の結果（状態コード）はすでに分かっている
      await res.body?.cancel().catch(() => undefined);
      if (res.status >= HTTP_OK_MIN && res.status < HTTP_REDIRECT_MIN) {
        const duplicate = delivery.duplicateOn200 && res.status === HTTP_DUPLICATE;
        return { target: delivery.target, status: duplicate ? "duplicate" : "sent", attempts: attempt, httpStatus: res.status };
      }
      const redirected = res.status < HTTP_ERROR_MIN;
      const reason: OutcomeReason = redirected ? "redirect" : (REASON_BY_STATUS[res.status] ?? "http_error");
      last = { target: delivery.target, status: "failed", attempts: attempt, httpStatus: res.status, reason };
      mayRetry = !redirected && isRetryableStatus(res.status) && delivery.retryAmbiguous;
      wait = retryAfterMs(res);
    } catch (err) {
      const failure = failureReason(err);
      last = { target: delivery.target, status: "failed", attempts: attempt, reason: failure.reason };
      mayRetry = delivery.retryAmbiguous || failure.notConnected;
    }
    if (!mayRetry) return last;
    if (attempt < maxAttempts) {
      const ceiling = base * 2 ** (attempt - 1);
      // 半分から全部の間でばらつかせる（同時に再試行が集中しないように）
      await sleep(wait ?? Math.floor(ceiling * (0.5 + random() * 0.5)));
    }
  }
  return last;
}

function sign(secret: string, body: string): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
}

/**
 * イベントを、cloud.json の webhooks と（TORUS_ENDPOINT と TORUS_API_KEY があれば）Torus Cloud に送る。
 * 失敗しても例外は投げず、送り先ごとの結果を返す。送り先が1つもなければ空の配列
 */
export async function sendEvent(event: TorusEvent, config: CloudConfig | null, deps: SendDeps): Promise<SendOutcome[]> {
  const requests: (Delivery | SendOutcome)[] = [];
  const commonHeaders = {
    "Content-Type": "application/json",
    "Idempotency-Key": event.event_id,
    "User-Agent": `torus-code/${deps.toolVersion}`,
  };
  const secret = deps.env.TORUS_WEBHOOK_SECRET;
  const jsonBody = JSON.stringify(event);
  for (const hook of config?.webhooks ?? []) {
    if (!hook.events.includes(event.type)) continue;
    const url = deps.env[hook.urlEnv];
    if (!url) {
      requests.push({ target: hook.urlEnv, status: "skipped", attempts: 0, reason: "url_env_unset" });
      continue;
    }
    if (checkUrl(url) !== null) {
      requests.push({ target: hook.urlEnv, status: "skipped", attempts: 0, reason: "invalid_url" });
      continue;
    }
    const body = hook.format === "slack" ? JSON.stringify(buildSlackBody(event, deps.t)) : jsonBody;
    const headers: Record<string, string> = { ...commonHeaders };
    if (secret) headers["X-Torus-Signature"] = sign(secret, body);
    requests.push({ target: hook.urlEnv, url, headers, body, duplicateOn200: false, retryAmbiguous: hook.format !== "slack" });
  }
  const key = deps.env.TORUS_API_KEY;
  const endpoint = readEndpoint(deps.env);
  if (endpoint.kind === "ok" && key) {
    requests.push({
      target: "cloud",
      url: `${endpoint.endpoint}/v1/events`,
      headers: { ...commonHeaders, Authorization: `Bearer ${key}` },
      body: jsonBody,
      duplicateOn200: true,
      retryAmbiguous: true,
    });
  }
  return Promise.all(requests.map((r) => ("url" in r ? post(r, deps) : r)));
}
