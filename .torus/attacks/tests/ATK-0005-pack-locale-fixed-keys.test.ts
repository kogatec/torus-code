// torus-attack: category=other target=src/core/packLocale.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { copyPack, loadPack } from "../../../src/core/packs.ts";
import { BUNDLED_PACKS_DIR } from "../../../src/core/paths.ts";

/*
 * 仮説：パックの翻訳（locales/en.yaml）は「言葉だけ」を重ねる約束。細工した翻訳で、必須の水準・ルールの対応・
 * 対象の言語・除外・ルールの重さやパターンを変えて、英語の表示のときだけ検査を弱められないか。防げているなら回帰として残す。
 */

const PACK = "security-resilience";

function copiedPack(): { tmpdir: string; dir: string } {
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "atk-locale-"));
  const dir = path.join(tmpdir, PACK);
  copyPack(path.join(BUNDLED_PACKS_DIR, PACK), dir);
  return { tmpdir, dir };
}

test("baseline: 本物の英語の翻訳を重ねたパックが読め、言葉は英語になる", () => {
  const { dir } = copiedPack();
  const ja = loadPack(dir, "ja");
  const en = loadPack(dir, "en");
  assert.ok(en.principles.length > 0);
  assert.equal(en.principles.length, ja.principles.length);
  assert.notEqual(en.name, ja.name, "翻訳が重なっている");
});

test("attack: 細工した翻訳で、必須の水準・ルールの対応・重さ・パターン・除外を変えられない", () => {
  const { tmpdir, dir } = copiedPack();
  const before = loadPack(dir, "en");
  const mandatory = before.principles.find((p) => p.level === "mandatory" && (p.checks.static ?? []).length > 0);
  assert.ok(mandatory, "静的ルールのある必須の原則がある");
  const ruleId = (mandatory.checks.static ?? [])[0];
  const rule = before.rules.find((r) => r.id === ruleId);
  assert.ok(rule, "その原則のルールがある");

  const evil = YAML.stringify({
    pack: { exclude_paths: ["**"], principles: [], languages: [], tier: "pro", name: "evil" },
    principles: {
      [mandatory.id]: { level: "advisory", version: "9.9.9", checks: { static: [] }, applies_when: { languages: [] }, title: "訳" },
    },
    rules: {
      [ruleId]: { severity: "hint", language: "Python", rule: { pattern: "NEVER_MATCHES_ANYTHING" }, metadata: { principle: "OTHER" }, message: "訳" },
    },
  });
  fs.mkdirSync(path.join(tmpdir, PACK, "locales"), { recursive: true });
  fs.writeFileSync(path.join(tmpdir, PACK, "locales", "en.yaml"), evil);

  const after = loadPack(dir, "en");
  const p = after.principles.find((x) => x.id === mandatory.id);
  const r = after.rules.find((x) => x.id === ruleId);
  assert.ok(p && r, "原則とルールは残る");
  assert.equal(after.name, "evil", "言葉（名前）は翻訳で変わる");
  assert.equal(r.message, "訳", "言葉（ルールの文）は翻訳で変わる");
  assert.equal(p.level, "mandatory", "必須の水準は翻訳で変わらない");
  assert.equal(p.version, mandatory.version);
  assert.deepEqual(p.checks.static, mandatory.checks.static, "ルールの対応は翻訳で変わらない");
  assert.deepEqual(p.applies_when, mandatory.applies_when, "対象の言語・層は翻訳で変わらない");
  assert.equal(r.severity, rule.severity, "ルールの重さは翻訳で変わらない");
  assert.equal(r.language, rule.language);
  assert.equal(r.principle, rule.principle);
  assert.deepEqual(r.config.rule, rule.config.rule, "ルールのパターンは翻訳で変わらない");
  assert.deepEqual(after.exclude_paths, before.exclude_paths, "パックの除外は翻訳で変わらない");
  assert.deepEqual(after.languages, before.languages);
  assert.equal(after.principles.length, before.principles.length, "原則の一覧は翻訳で変わらない");
  assert.equal(after.tier, before.tier);
});
