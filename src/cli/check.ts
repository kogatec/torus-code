import path from "node:path";
import { reportResult } from "../core/cloud-ops.ts";
import { check, type CheckResult, type Finding } from "../core/checker.ts";
import { renderCheckReport } from "../core/render.ts";
import { loadCompiled } from "../core/resolve.ts";
import { checkStaged } from "../core/staged.ts";
import { t } from "../core/i18n.ts";
import { parse, out, configuredPaths, oneOf, printNotices } from "./common.ts";

/** 検査（check） */

function failsOn(result: CheckResult, failOn: string): boolean {
  const any = (pred: (f: Finding) => boolean) => result.findings.some(pred);
  switch (failOn) {
    case "never":
      return false;
    case "error":
      return any((f) => f.blocking || f.severity === "error");
    case "warning":
      return any((f) => f.blocking || f.severity === "error" || f.severity === "warning");
    default:
      return any((f) => f.blocking);
  }
}

/** 変更・指定したファイルを検査する（`torus check`）。必須の違反があれば 1、検査できなければ 2 で終わる */
export async function cmdCheck(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    diff: { type: "string" },
    changed: { type: "boolean" },
    staged: { type: "boolean" },
    json: { type: "boolean" },
    report: { type: "boolean" },
    "fail-on": { type: "string" },
  });
  const failOn = oneOf(values["fail-on"], ["blocking", "error", "warning", "never"] as const, "--fail-on") ?? "blocking";
  const otherTargets = [positionals.length > 0, values.diff !== undefined, Boolean(values.changed)];
  if (values.staged && otherTargets.some(Boolean)) {
    throw new Error(t("cli.err.stagedAlone"));
  }
  const paths = configuredPaths(values);
  const compiled = loadCompiled(paths);
  const diffBase: string | undefined = values.diff ?? (values.changed ? "HEAD" : undefined);
  const result = values.staged
    ? checkStaged(paths, compiled)
    : check(paths, compiled, { paths: positionals.map((p) => path.resolve(p)), diffBase });
  out(values.json ? JSON.stringify(result, null, 2) : renderCheckReport(result));
  // 送るのは --report のときだけ（CI 用）。失敗しても終了コードは変えない
  if (values.report) printNotices(await reportResult({ paths, type: "check.completed", result, deltaTotal: null }), Boolean(values.json));
  // 検査そのものを実行できなかったときは、違反がないと確かめられていないので、--fail-on に関係なく通さない
  if (result.errors.length > 0) return 2;
  return failsOn(result, failOn) ? 1 : 0;
}
