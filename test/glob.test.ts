import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesAny, matchesGlob } from "../src/core/glob.ts";

test("**/ は0個以上のディレクトリに一致する", () => {
  assert.ok(matchesGlob("a.test.ts", "**/*.test.ts"));
  assert.ok(matchesGlob("src/a.test.ts", "**/*.test.ts"));
  assert.ok(matchesGlob("src/deep/er/a.test.ts", "**/*.test.ts"));
  assert.ok(!matchesGlob("src/a.ts", "**/*.test.ts"));
  assert.ok(matchesGlob("tests/x.py", "**/tests/**"));
  assert.ok(matchesGlob("pkg/tests/sub/x.py", "**/tests/**"));
  assert.ok(!matchesGlob("pkg/attests/x.py", "**/tests/**"));
});

test("* は / をまたがない", () => {
  assert.ok(matchesGlob("src/a.ts", "src/*.ts"));
  assert.ok(!matchesGlob("src/sub/a.ts", "src/*.ts"));
  assert.ok(matchesGlob("src/sub/a.ts", "src/**"));
  assert.ok(matchesGlob("src/sub/a.ts", "src/**/*.ts"));
});

test("? は / 以外の1文字に一致する", () => {
  assert.ok(matchesGlob("a1.ts", "a?.ts"));
  assert.ok(!matchesGlob("a12.ts", "a?.ts"));
  assert.ok(!matchesGlob("a/.ts", "a?.ts"));
});

test(". などの記号は文字として扱う", () => {
  assert.ok(matchesGlob("a.ts", "a.ts"));
  assert.ok(!matchesGlob("axts", "a.ts"));
  assert.ok(matchesGlob("src/(x)/a.ts", "src/(x)/a.ts"));
});

test("ディレクトリに一致すれば、その中身もすべて一致する（.gitignore と同じ）。末尾の / はディレクトリを表す", () => {
  assert.ok(matchesGlob("legacy/a.ts", "legacy"));
  assert.ok(matchesGlob("legacy/deep/a.ts", "legacy"));
  assert.ok(matchesGlob("src/generated/x.ts", "src/generated/"));
  assert.ok(matchesGlob("pkg/generated/x.ts", "**/generated"));
  assert.ok(matchesGlob("scripts/sub/a.ts", "scripts/*"));
  assert.ok(!matchesGlob("legacy2/a.ts", "legacy"));
  assert.ok(!matchesGlob("src/legacy.ts", "legacy"));
  assert.ok(!matchesGlob("src/a.ts", "src/generated/"));
});

test("{a,b} はどちらかに一致する。閉じていない { は文字として扱う", () => {
  assert.ok(matchesGlob("src/a.test.ts", "**/*.{test,spec}.ts"));
  assert.ok(matchesGlob("src/a.spec.ts", "**/*.{test,spec}.ts"));
  assert.ok(!matchesGlob("src/a.ts", "**/*.{test,spec}.ts"));
  assert.ok(matchesGlob("a{b.ts", "a{b.ts"));
});

test("{ } は , を含むときだけ選択肢として読み、{name} のような文字どおりの指定はそのまま一致する（bash と同じ）", () => {
  assert.ok(matchesGlob("{{cookiecutter.slug}}/a.ts", "{{cookiecutter.slug}}/**"));
  assert.ok(matchesGlob("src/{name}/a.ts", "src/{name}/**"));
  assert.ok(!matchesGlob("src/name/a.ts", "src/{name}/**"));
});

test("matchesAny はどれか1つに一致すればよい", () => {
  assert.ok(matchesAny("src/a.test.ts", ["docs/**", "**/*.test.ts"]));
  assert.ok(!matchesAny("src/a.ts", ["docs/**", "**/*.test.ts"]));
  assert.ok(!matchesAny("src/a.ts", []));
});
