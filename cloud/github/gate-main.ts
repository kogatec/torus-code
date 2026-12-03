// Action の入口。判定は gate.ts。ここには「直接実行されたか」の判定を置かない
// （パスに空白やシンボリックリンクがあると、その判定が偽になり、何も検査せずに通ってしまうため）。
import { run } from "./gate.ts";

try {
  process.exitCode = run(process.argv.slice(2), process.env, (s) => process.stdout.write(`${s}\n`));
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
