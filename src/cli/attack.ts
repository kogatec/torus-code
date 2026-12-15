import { attackMaterial, attackRecord, attackRun, attackStatus, attackWaive, type AttackArgs } from "../core/attack/commands.ts";
import { loadCompiled } from "../core/resolve.ts";
import { parse, configuredPaths } from "./common.ts";

/** 攻撃テスト（attack） */

const ATTACK_ACTIONS = new Set(["run", "record", "status", "waive"]);

/** `torus attack`：材料の提示・登録・実行・一覧・受け入れ。処理は src/core/attack/ にあり、ここは引数を解釈して振り分けるだけ */
export async function cmdAttack(args: string[]): Promise<number> {
  const action = ATTACK_ACTIONS.has(args[0] ?? "") ? args[0] : "";
  const { values, positionals } = parse(action ? args.slice(1) : args, {
    changed: { type: "boolean" },
    diff: { type: "string" },
    json: { type: "boolean" },
    id: { type: "string", multiple: true },
    file: { type: "string" },
    title: { type: "string" },
    category: { type: "string" },
    target: { type: "string", multiple: true },
    scenario: { type: "string" },
    fix: { type: "string" },
    "expect-defended": { type: "boolean" },
    replace: { type: "string" },
    reason: { type: "string" },
  });
  const paths = configuredPaths(values);
  const given: AttackArgs = { ...values, positionals };
  switch (action) {
    case "run":
      return attackRun(paths, given);
    case "record":
      return attackRecord(paths, given);
    case "status":
      return attackStatus(paths, given);
    case "waive":
      return attackWaive(paths, given);
    default:
      return attackMaterial(paths, loadCompiled(paths).profile, given);
  }
}
