import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { attackRecord, type AttackArgs } from "../src/core/attack/commands.ts";
import { readRegistry, transition, writeRegistry } from "../src/core/attack/registry.ts";
import type { AttackEntry } from "../src/core/attack/types.ts";
import { projectPaths, type ProjectPaths } from "../src/core/paths.ts";
import "./helpers.ts";

const TESTS = ".torus/attacks/tests";

function sandbox(): { tmpdir: string; paths: ProjectPaths } {
  const tmpdir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "torus-replace-")));
  fs.mkdirSync(path.join(tmpdir, TESTS), { recursive: true });
  fs.mkdirSync(path.join(tmpdir, "src"), { recursive: true });
  return { tmpdir, paths: projectPaths(tmpdir) };
}

/** 置き換えに使う、いつも通るだけのテスト */
function writeDraft(tmpdir: string, name: string): string {
  const file = path.join(tmpdir, TESTS, name);
  fs.writeFileSync(file, 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("baseline: 何もしない", () => { assert.equal(1, 1); });\n');
  return file;
}

function args(over: Partial<AttackArgs>): AttackArgs {
  return { title: "t", category: "db_write", target: ["src/a.ts"], scenario: "s", fix: "f", positionals: [], ...over };
}

/** ATK-0001 が1件だけの登録簿 */
function seed(paths: ProjectPaths, tmpdir: string, over: Partial<AttackEntry>): void {
  const testFile = `${TESTS}/ATK-0001-old.test.ts`;
  fs.writeFileSync(path.join(tmpdir, testFile), "// 前の版\n");
  const entry: AttackEntry = {
    id: "ATK-0001", title: "old", category: "db_write", language: "typescript", testFile, targets: ["src/a.ts"],
    scenario: "s", fix: "f", status: "registered", rounds: 0, regressed: false,
    createdAt: "2026-12-01T00:00:00.000Z", lastRun: null, waived: null, ...over,
  };
  writeRegistry(paths, { version: 1, nextId: 2, attacks: [entry] });
}

function replaced(paths: ProjectPaths, tmpdir: string): AttackEntry {
  assert.equal(attackRecord(paths, args({ file: writeDraft(tmpdir, "replace-draft.test.ts"), replace: "ATK-0001" })), 0);
  const entry = readRegistry(paths).attacks.find((a) => a.id === "ATK-0001");
  assert.ok(entry);
  return entry;
}

const at = "2026-12-06T00:00:00.000Z";

test("実証済みの攻撃を置き換えても実証済みのまま。新しいテストが一度破れるまで、防御されても修正済みにしない", () => {
  const { tmpdir, paths } = sandbox();
  seed(paths, tmpdir, { status: "demonstrated", rounds: 2 });
  const entry = replaced(paths, tmpdir);
  assert.deepEqual([entry.status, entry.unprovenReplacement, entry.rounds], ["demonstrated", true, 2]);
  const defended = transition(entry, { outcome: "defended", reason: null, ms: 1, at });
  assert.deepEqual([defended.status, defended.lastRun?.reason], ["demonstrated", "replaced-never-failed"]);
  // 新しいテストも破れた（同じ穴を確かめている）あとなら、直して防御されれば修正済み
  const exploited = transition(entry, { outcome: "exploited", reason: null, ms: 1, at });
  assert.equal(exploited.unprovenReplacement, undefined);
  assert.equal(transition(exploited, { outcome: "defended", reason: null, ms: 1, at }).status, "fixed");
});

test("人が受け入れた攻撃は、置き換えても受け入れのまま（理由と日時も残る）", () => {
  const { tmpdir, paths } = sandbox();
  const waived = { reason: "利用者が受け入れた", at: "2026-12-02T00:00:00.000Z" };
  seed(paths, tmpdir, { status: "waived", waived });
  const entry = replaced(paths, tmpdir);
  assert.equal(entry.status, "waived");
  assert.deepEqual(entry.waived, waived);
});
