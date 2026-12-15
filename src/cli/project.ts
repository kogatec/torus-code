import { renderCloudStatus } from "../core/cloud-ops.ts";
import { exportAgentsMd, exportCursorRules, exportGitHook } from "../core/exporters.ts";
import { type ProjectPaths } from "../core/paths.ts";
import { applyUpdate, checkLock, planUpdate, relock } from "../core/project.ts";
import { findPrincipleForExplain, levelLabel, renderExplain } from "../core/render.ts";
import { loadCompiled } from "../core/resolve.ts";
import { t } from "../core/i18n.ts";
import { parse, out, configuredPaths } from "./common.ts";
import { describeSetup } from "./style.ts";

/** 設定の状態・原則・パックの更新・書き出し（status・principles・explain・cloud・update・lock・export） */

/** 設定・パック・lock.json の状態を出す（`torus status`） */
export function cmdStatus(args: string[]): number {
  const { values } = parse(args, {});
  const paths = configuredPaths(values);
  const compiled = loadCompiled(paths);
  out(t("cli.status.project", { path: paths.root }));
  out(t("cli.status.config", { path: paths.profile }));
  for (const line of describeSetup(compiled)) out(line);
  out(t("cli.status.packs"));
  for (const p of compiled.packs) {
    out(
      t("cli.status.packItem", {
        id: p.id,
        version: p.version,
        hash: p.hash,
        role: p.role === "primary" ? t("cli.status.rolePrimary") : t("cli.status.roleSecondary", { weight: p.weight }),
      }),
    );
  }
  const lock = checkLock(paths);
  out(lock.ok ? t("cli.status.lockOk") : t("cli.status.lockProblems"));
  for (const problem of lock.problems) out(`  - ${problem}`);
  if (compiled.warnings.length) {
    out(t("cli.status.warnings"));
    for (const w of compiled.warnings) out(`  - ${w}`);
  }
  if (compiled.skipped.length) {
    out(t("cli.status.skipped"));
    for (const s of compiled.skipped) out(t("cli.status.skippedItem", { id: s.id, reason: s.reason }));
  }
  return 0;
}

/** 有効な原則の一覧を出す（`torus principles`） */
export function cmdPrinciples(args: string[]): number {
  const { values } = parse(args, { json: { type: "boolean" } });
  const compiled = loadCompiled(configuredPaths(values));
  if (values.json) {
    out(
      JSON.stringify(
        compiled.principles.map((p) => ({
          id: p.id,
          level: p.level,
          summary: p.summary,
          title: p.title,
          pack: p.pack,
          rank: p.rank,
        })),
        null,
        2,
      ),
    );
  } else {
    for (const p of compiled.principles) out(`[${p.id}] ${levelLabel(p.level)} ${p.summary}`);
  }
  return 0;
}

/** 原則の理由・検査・例を出す（`torus explain <ID>`）。未設定でも同梱のパックから探す */
export function cmdExplain(args: string[]): number {
  const { values, positionals } = parse(args, {});
  const id = positionals[0];
  if (!id) throw new Error(t("cli.err.needId"));
  let paths: ProjectPaths | null = null;
  try {
    paths = configuredPaths(values);
  } catch {
    // 未設定でも、同梱パックから探せる
  }
  const found = findPrincipleForExplain(paths, paths ? loadCompiled(paths) : null, id);
  if (!found) throw new Error(t("cli.err.noPrinciple", { id }));
  out(renderExplain(found));
  return 0;
}

/** Torus Cloud の設定と状態を出す（`torus cloud status`） */
export async function cmdCloud(args: string[]): Promise<number> {
  const { positionals, values } = parse(args, {});
  const sub = positionals[0];
  if (sub !== "status") throw new Error(t("cli.err.cloudSub", { sub: sub ?? "" }));
  const paths = configuredPaths(values);
  for (const line of await renderCloudStatus(paths)) out(line);
  return 0;
}

/** 同梱のパックとの差分を出し、--yes なら取り込む（`torus update`） */
export function cmdUpdate(args: string[]): number {
  const { values } = parse(args, { yes: { type: "boolean" } });
  const paths = configuredPaths(values);
  const plans = planUpdate(paths);
  if (plans.length === 0) {
    out(t("cli.update.none"));
    return 0;
  }
  for (const plan of plans) {
    out(t("cli.update.pack", { pack: plan.pack, from: plan.from, to: plan.to }));
    out(t("cli.update.added", { list: plan.diff.added.join(", ") || t("label.none") }));
    out(t("cli.update.removed", { list: plan.diff.removed.join(", ") || t("label.none") }));
    out(t("cli.update.changed", { list: plan.diff.changed.join(", ") || t("label.none") }));
    out(t("cli.update.rules", { value: plan.diff.rulesChanged ? t("label.yes") : t("label.none") }));
    if (plan.diff.localesChanged) out(t("cli.update.locales"));
  }
  if (values.yes) {
    applyUpdate(paths, plans.map((p) => p.pack));
    out(t("cli.update.done"));
  } else {
    out(t("cli.update.hint"));
  }
  return 0;
}

/** パックの中身を lock.json に記録し直す（`torus lock`） */
export function cmdLock(args: string[]): number {
  const { values } = parse(args, {});
  relock(configuredPaths(values));
  out(t("cli.lock.done"));
  return 0;
}

/** ほかの道具向けの設定を書き出す（`torus export agents-md|cursor|git-hook`） */
export function cmdExport(args: string[]): number {
  const { values, positionals } = parse(args, {});
  const target = positionals[0];
  if (!["agents-md", "cursor", "git-hook"].includes(target ?? "")) {
    throw new Error(t("cli.err.exportTarget"));
  }
  const paths = configuredPaths(values);
  let file: string;
  if (target === "git-hook") file = exportGitHook(paths);
  else if (target === "cursor") file = exportCursorRules(paths, loadCompiled(paths));
  else file = exportAgentsMd(paths, loadCompiled(paths));
  out(t("cli.export.done", { file }));
  return 0;
}
