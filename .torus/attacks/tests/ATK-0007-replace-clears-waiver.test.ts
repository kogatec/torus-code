// torus-attack: category=db_write target=src/core/attack/commands.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { attackRecord, type AttackArgs } from "../../../src/core/attack/commands.ts";
import { readRegistry, writeRegistry } from "../../../src/core/attack/registry.ts";
import { projectPaths } from "../../../src/core/paths.ts";

function sandbox() {
  const tmpdir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atk-waiver-")));
  fs.mkdirSync(path.join(tmpdir, ".torus/attacks/tests"), { recursive: true });
  fs.mkdirSync(path.join(tmpdir, "src"), { recursive: true });
  return { tmpdir, paths: projectPaths(tmpdir) };
}

function writeDraft(tmpdir: string, name: string): string {
  const file = path.join(tmpdir, ".torus/attacks/tests", name);
  fs.writeFileSync(
    path.join(tmpdir, ".torus/attacks/tests", name),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("baseline: 何もしない", () => { assert.equal(1, 1); });\n',
  );
  return file;
}

function args(over: Partial<AttackArgs>): AttackArgs {
  return { title: "t", category: "db_write", target: ["src/a.ts"], scenario: "s", fix: "f", positionals: [], ...over } as AttackArgs;
}

/** 人が受け入れた（waived の）攻撃を1件入れた登録簿を作る */
function seedWaived(paths: ReturnType<typeof projectPaths>, tmpdir: string): void {
  const testFile = ".torus/attacks/tests/ATK-0001-accepted.test.ts";
  fs.writeFileSync(path.join(tmpdir, testFile), "// 受け入れた版\n");
  writeRegistry(paths, {
    version: 1,
    nextId: 2,
    attacks: [
      {
        id: "ATK-0001", title: "accepted", category: "db_write", language: "typescript", testFile, targets: ["src/a.ts"],
        scenario: "s", fix: "f", status: "waived", rounds: 0, regressed: false,
        createdAt: "2026-12-01T00:00:00.000Z", lastRun: null,
        waived: { reason: "利用者が受け入れた", at: "2026-12-02T00:00:00.000Z" },
      },
    ],
  });
}

test("baseline: 置き換えなしの登録は、既存の受け入れ（waived）を変えない", () => {
  const { tmpdir, paths } = sandbox();
  seedWaived(paths, tmpdir);
  assert.equal(attackRecord(paths, args({ file: writeDraft(tmpdir, "other-draft.test.ts") })), 0);
  const accepted = readRegistry(paths).attacks.find((a) => a.id === "ATK-0001");
  assert.equal(accepted?.status, "waived");
  assert.ok(accepted?.waived, "受け入れの記録が残る");
});

test("attack: 受け入れた攻撃を、置き換えで受け入れなしに戻せない", () => {
  const { tmpdir, paths } = sandbox();
  seedWaived(paths, tmpdir);
  const draft = writeDraft(tmpdir, "replace-draft.test.ts");
  attackRecord(paths, args({ file: draft, replace: "ATK-0001" }));
  const after = readRegistry(paths).attacks.find((a) => a.id === "ATK-0001");
  assert.equal(after?.status, "waived", "人が決めた受け入れが、AI の置き換えで消えた");
  assert.ok(after?.waived, "受け入れの理由と日時が消えた");
});
