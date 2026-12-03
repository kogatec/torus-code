import fs from "node:fs";
import path from "node:path";
import { isCompleteRun, buildEvent, readGitInfo, sendEvent, type SendOutcome } from "./events.ts";
import type { CheckResult } from "./checker.ts";
import { describeConfigError, loadCloudConfigFile, readEndpoint, type CloudConfig, type EventType } from "./cloud-config.ts";
import { t } from "./i18n.ts";
import { packFeature, resolveEntitlements, type Entitlements } from "./license.ts";
import { listPacks } from "./packs.ts";
import { BUNDLED_PACKS_DIR, type ProjectPaths } from "./paths.ts";
import { TOOL_VERSION } from "./project.ts";

export interface CloudEnv {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
}

export function cloudConfigFile(paths: ProjectPaths): string {
  return path.join(paths.torusDir, "cloud.json");
}

export function licenseCacheFile(paths: ProjectPaths): string {
  return path.join(paths.cacheDir, "license.json");
}

/** 鍵を送る先。環境変数 TORUS_ENDPOINT だけから読む（コミットされる cloud.json は PR で書き換えられるため）。決まりを守らない値は null */
function endpointOf(env: Record<string, string | undefined>): string | null {
  const result = readEndpoint(env);
  return result.kind === "ok" ? result.endpoint : null;
}

/** 今の権利を決める（鍵と TORUS_ENDPOINT があれば確認、なければ oss） */
export function currentEntitlements(paths: ProjectPaths, io: CloudEnv = {}): Promise<Entitlements> {
  const env = io.env ?? process.env;
  return resolveEntitlements({
    env,
    fetch: io.fetch ?? fetch,
    now: () => new Date(),
    cacheFile: licenseCacheFile(paths),
    // 形が不正な値は、そのまま渡して resolveEntitlements に理由コード（invalid_endpoint）を返させる
    endpoint: env.TORUS_ENDPOINT?.trim() || null,
    toolVersion: TOOL_VERSION,
  });
}

/**
 * tier: pro のパックを「選ぶとき」の確認。権利（pack:<id>）がなければ、取り方を添えて断る（例外を投げる）。
 * すでに .torus/packs に写してあるパックは確かめない（フック・check・resolve を速く、オフラインで動かすため）。
 * 権利を確かめるのは、写していない pro パックを選ぶときだけ（無料のパックだけなら通信しない）
 */
export async function assertPackEntitlements(paths: ProjectPaths, ids: string[], io: CloudEnv = {}): Promise<void> {
  const bundled = new Map(listPacks(BUNDLED_PACKS_DIR).map((p) => [p.id, p]));
  const locked = [...new Set(ids)].filter(
    (id) => bundled.get(id)?.tier === "pro" && !fs.existsSync(path.join(paths.packsDir, id, "pack.yaml")),
  );
  if (locked.length === 0) return;
  const entitlements = await currentEntitlements(paths, io);
  const missing = locked.filter((id) => !entitlements.features.includes(packFeature(id)));
  if (missing.length === 0) return;
  const notice = entitlements.notice ? ` ${t("cloud.pack.reason", { reason: t(`cloud.notice.${entitlements.notice}`) })}` : "";
  throw new Error(t("cloud.pack.locked", { packs: missing.join(", "), feature: packFeature(missing[0]) }) + notice);
}

/** 送り先があるか：cloud.json の webhook、または（TORUS_ENDPOINT と TORUS_API_KEY） */
export function hasDestinations(config: CloudConfig | null, env: Record<string, string | undefined>): boolean {
  return (config?.webhooks.length ?? 0) > 0 || (endpointOf(env) !== null && Boolean(env.TORUS_API_KEY));
}

/** 送信の結果を 1 行にまとめる */
export function summarizeOutcomes(outcomes: SendOutcome[]): string {
  const sent = outcomes.filter((o) => o.status === "sent" || o.status === "duplicate");
  const problems = outcomes.filter((o) => o.status === "failed" || o.status === "skipped");
  if (problems.length === 0) return t("cloud.report.sent", { count: sent.length });
  const details = problems
    .map((o) => t("cloud.report.item", { target: o.target, reason: t(`cloud.reason.${o.reason ?? "network_error"}`) }))
    .join(t("list.sep"));
  return t("cloud.report.partial", { sent: sent.length, details });
}

export interface ReportRequest {
  paths: ProjectPaths;
  type: EventType;
  result: CheckResult;
  /** audit.completed のとき、前回からの増減。わからなければ null */
  deltaTotal: number | null;
  io?: CloudEnv;
}

/**
 * 検査の結果を、設定された送り先へ送る。知らせる 1 行（あれば）を返す。例外は投げず、終了コードにも関わらない。
 * 送り先がなければ何もしない。検査を最後まで実行できなかったときは送らない
 */
export async function reportResult({ paths, type, result, deltaTotal, io = {} }: ReportRequest): Promise<string[]> {
  const env = io.env ?? process.env;
  try {
    const loaded = loadCloudConfigFile(cloudConfigFile(paths));
    if (loaded.kind === "invalid") return [t("cloud.report.configError", { detail: describeConfigError(loaded.errors[0]) })];
    const config = loaded.kind === "ok" ? loaded.config : null;
    if (!hasDestinations(config, env)) return [];
    if (!isCompleteRun(result)) return [t("cloud.report.incomplete")];
    const event = buildEvent({ type, root: paths.root, result, deltaTotal, toolVersion: TOOL_VERSION, git: readGitInfo(paths.root) });
    const outcomes = await sendEvent(event, config, { env, fetch: io.fetch ?? fetch, toolVersion: TOOL_VERSION, t });
    return outcomes.length === 0 ? [] : [summarizeOutcomes(outcomes)];
  } catch (err) {
    return [t("cloud.report.failedUnexpected", { message: (err as Error).message })];
  }
}

/** torus cloud status の本文 */
export async function renderCloudStatus(paths: ProjectPaths, io: CloudEnv = {}): Promise<string[]> {
  const env = io.env ?? process.env;
  const lines: string[] = [t("cloud.status.heading")];
  const file = cloudConfigFile(paths);
  const loaded = loadCloudConfigFile(file);
  let config: CloudConfig | null = null;
  if (loaded.kind === "absent") {
    lines.push(t("cloud.status.noConfig", { path: file }));
  } else if (loaded.kind === "invalid") {
    lines.push(t("cloud.status.invalidConfig", { path: file }));
    for (const e of loaded.errors) lines.push(`  - ${describeConfigError(e)}`);
  } else {
    config = loaded.config;
    lines.push(t("cloud.status.config", { path: file }));
  }
  const endpoint = readEndpoint(env);
  if (endpoint.kind === "ok") lines.push(t("cloud.status.endpoint", { value: endpoint.endpoint }));
  else lines.push(t(endpoint.kind === "none" ? "cloud.status.endpointUnset" : "cloud.status.endpointInvalid"));
  lines.push(t(env.TORUS_API_KEY ? "cloud.status.keySet" : "cloud.status.keyUnset"));
  const ent = await currentEntitlements(paths, io);
  lines.push(t("cloud.status.plan", { plan: ent.plan, source: t(`cloud.source.${ent.source}`) }));
  lines.push(t("cloud.status.features", { list: ent.features.length ? ent.features.join(t("list.sep")) : t("label.none") }));
  if (ent.expiresAt) lines.push(t("cloud.status.expires", { at: ent.expiresAt }));
  if (ent.notice) lines.push(t("cloud.status.notice", { text: t(`cloud.notice.${ent.notice}`) }));
  lines.push(t("cloud.status.destinations"));
  const state = (ok: boolean) => t(ok ? "cloud.status.set" : "cloud.status.notSet");
  for (const hook of config?.webhooks ?? []) {
    lines.push(
      t("cloud.status.webhook", { env: hook.urlEnv, format: hook.format, events: hook.events.join(t("list.sep")), state: state(Boolean(env[hook.urlEnv])) }),
    );
  }
  lines.push(t("cloud.status.cloud", { state: t(endpoint.kind === "ok" && env.TORUS_API_KEY ? "cloud.status.ready" : "cloud.status.notReady") }));
  lines.push(t(env.TORUS_WEBHOOK_SECRET ? "cloud.status.signingOn" : "cloud.status.signingOff"));
  return lines;
}
