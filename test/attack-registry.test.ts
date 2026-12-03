import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { projectPaths } from "../src/core/paths.ts";
import { readRegistry, registryFile, transition, writeRegistry, type AttackEntry, type AttackStatus, type RunOutcome } from "../src/core/attack/index.ts";
import { tmpDir } from "./helpers.ts";

function entry(over: Partial<AttackEntry> = {}): AttackEntry {
  return {
    id: "ATK-0001",
    title: "t",
    category: "payment",
    language: "typescript",
    testFile: ".torus/attacks/tests/ATK-0001-x.test.ts",
    targets: ["src/a.ts"],
    scenario: "s",
    fix: "f",
    status: "registered",
    rounds: 0,
    regressed: false,
    createdAt: "2026-12-03T00:00:00.000Z",
    lastRun: null,
    waived: null,
    ...over,
  };
}
const run = (outcome: RunOutcome, reason: AttackEntry["lastRun"] extends infer L ? (L extends { reason: infer R } ? R : never) : never = null) => ({
  outcome,
  reason,
  ms: 5,
  at: "2026-12-03T01:00:00.000Z",
});

test("遷移：設計 §8.3 の表", () => {
  const step = (status: AttackStatus, outcome: RunOutcome, over: Partial<AttackEntry> = {}) => transition(entry({ status, ...over }), run(outcome));
  const a = step("registered", "exploited");
  assert.deepEqual([a.status, a.rounds, a.regressed], ["demonstrated", 0, false]);
  const b = step("registered", "defended");
  assert.deepEqual([b.status, b.lastRun?.reason], ["inconclusive", "never-failed"]);
  assert.equal(step("registered", "inconclusive").status, "inconclusive");
  assert.equal(step("inconclusive", "inconclusive").status, "inconclusive");
  const c = step("demonstrated", "exploited", { rounds: 1 });
  assert.deepEqual([c.status, c.rounds], ["demonstrated", 2]);
  assert.equal(step("demonstrated", "defended").status, "fixed");
  assert.equal(step("fixed", "defended").status, "fixed");
  const d = step("fixed", "exploited", { rounds: 2 });
  assert.deepEqual([d.status, d.rounds, d.regressed], ["demonstrated", 0, true]);
});

test("遷移：修正済みのあと判定できなくなった攻撃は、次に防御されれば fixed に戻る。実証済みは判定不能でも demonstrated のまま。一度も失敗を見ていないものは戻らない", () => {
  const demo = transition(entry({ status: "demonstrated", rounds: 1 }), run("inconclusive", "load-error"));
  assert.deepEqual([demo.status, demo.rounds, demo.lastRun?.reason], ["demonstrated", 1, "load-error"]);
  const broken = transition(entry({ status: "fixed" }), run("inconclusive", "load-error"));
  assert.deepEqual([broken.status, broken.wasDemonstrated], ["inconclusive", true]);
  assert.equal(transition(broken, run("defended")).status, "fixed");
  const again = transition(broken, run("exploited"));
  assert.deepEqual([again.status, again.rounds], ["demonstrated", 0]);
  const never = transition(entry({ status: "registered" }), run("defended"));
  assert.equal(transition(never, run("defended")).status, "inconclusive");
});

test("waived は実行しても変わらない", () => {
  const w = transition(entry({ status: "waived", waived: { reason: "r", at: "x" } }), run("exploited"));
  assert.equal(w.status, "waived");
});

test("登録簿：キーの並びが固定で、書いて読むと同じ。なければ空", () => {
  const paths = projectPaths(tmpDir());
  assert.deepEqual(readRegistry(paths), { version: 1, nextId: 1, attacks: [] });
  writeRegistry(paths, { version: 1, nextId: 2, attacks: [entry({ status: "fixed" })] });
  const text = fs.readFileSync(registryFile(paths), "utf8");
  assert.ok(text.endsWith("\n"));
  assert.deepEqual(Object.keys(JSON.parse(text).attacks[0]).slice(0, 4), ["id", "title", "category", "language"]);
  assert.equal(readRegistry(paths).attacks[0].status, "fixed");
  assert.equal(readRegistry(paths).nextId, 2);
});

test("登録簿が壊れていれば例外", () => {
  const paths = projectPaths(tmpDir());
  fs.mkdirSync(paths.root + "/.torus/attacks", { recursive: true });
  fs.writeFileSync(registryFile(paths), "{ broken");
  assert.throws(() => readRegistry(paths), /registry\.json/);
  fs.writeFileSync(registryFile(paths), JSON.stringify({ attacks: [{ id: 1 }] }));
  assert.throws(() => readRegistry(paths), /registry\.json/);
});
