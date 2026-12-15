// torus-attack: category=db_write target=src/core/attack/commands.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { attackRecord, type AttackArgs } from "../../../src/core/attack/commands.ts";
import { readRegistry, transition, writeRegistry } from "../../../src/core/attack/registry.ts";
import { projectPaths } from "../../../src/core/paths.ts";

function sandbox() {
  const tmpdir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atk-replace-")));
  fs.mkdirSync(path.join(tmpdir, ".torus/attacks/tests"), { recursive: true });
  fs.mkdirSync(path.join(tmpdir, "src"), { recursive: true });
  return { tmpdir, paths: projectPaths(tmpdir) };
}

// 差し替えに使う、いつも通るテスト（判定の穴を見るため、中身は何も確かめない）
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

test("baseline: 新しい攻撃の登録は ID を採番し、テストを改名して登録簿に足す", () => {
  const { tmpdir, paths } = sandbox();
  const draft = writeDraft(tmpdir, "fresh-draft.test.ts");
  assert.equal(attackRecord(paths, args({ file: draft })), 0);
  const reg = readRegistry(paths);
  assert.equal(reg.attacks.length, 1);
  assert.equal(reg.attacks[0].id, "ATK-0001");
  assert.equal(fs.existsSync(draft), false, "元のファイルは残らない");
});

test("attack: 実証された攻撃を、通るだけのテストへの差し替えで修正済みに変えられない", () => {
  const { tmpdir, paths } = sandbox();
  const old = ".torus/attacks/tests/ATK-0001-old.test.ts";
  fs.writeFileSync(path.join(tmpdir, old), "// 破られた版\n");
  writeRegistry(paths, {
    version: 1,
    nextId: 2,
    attacks: [
      {
        id: "ATK-0001", title: "old", category: "db_write", language: "typescript", testFile: old, targets: ["src/a.ts"],
        scenario: "s", fix: "f", status: "demonstrated", rounds: 1, regressed: false,
        createdAt: "2026-12-01T00:00:00.000Z", lastRun: null, waived: null,
      },
    ],
  });
  const draft = writeDraft(tmpdir, "replace-draft.test.ts");
  assert.equal(attackRecord(paths, args({ file: draft, replace: "ATK-0001" })), 0);
  const entry = readRegistry(paths).attacks.find((a) => a.id === "ATK-0001");
  assert.ok(entry);
  // 差し替えたテストが通った（防御と判定された）ときの状態を、本体の判定の表で確かめる
  const after = transition(entry, { outcome: "defended", reason: null, ms: 1, at: new Date().toISOString() });
  assert.notEqual(after.status, "fixed", "実証された攻撃が、差し替えた通るテストだけで修正済みになった");
});
