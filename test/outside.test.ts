import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { changedOutsideEdits } from "../src/core/outside.ts";
import { CLEAN_CODE, git, setupProject, write } from "./helpers.ts";

const AN_HOUR = 60 * 60 * 1000;

test("changedOutsideEdits：基準から変わった対応言語のファイルのうち、since より後に更新され、記録にないもの", () => {
  const { root, paths } = setupProject();
  git(root, "init", "-q");
  write(root, "src/a.ts", CLEAN_CODE);
  write(root, "src/old.ts", CLEAN_CODE);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  const base = git(root, "rev-parse", "HEAD").trim();
  const since = Date.now() - AN_HOUR / 2;

  write(root, "src/a.ts", CLEAN_CODE + "export const a = 1;\n"); // Edit・Write で書いた（記録あり）
  write(root, "src/new.ts", CLEAN_CODE); // Bash で書いた
  write(root, "notes.md", "# メモ\n"); // 対応言語ではない
  const old = write(root, "src/old.ts", CLEAN_CODE + "export const o = 1;\n"); // since より前に変わっていた
  fs.utimesSync(old, new Date(Date.now() - AN_HOUR), new Date(Date.now() - AN_HOUR));
  write(root, "src/later.ts", CLEAN_CODE);
  git(root, "add", "src/later.ts");
  git(root, "commit", "-q", "-m", "作業中のコミット"); // 基準より後のコミットも見る

  const found = changedOutsideEdits(paths, since, new Set(["src/a.ts"]), base);
  assert.deepEqual(found.files.sort(), ["src/later.ts", "src/new.ts"]);
  assert.equal(found.base, base);
});

test("changedOutsideEdits：基準のコミットが見つからなければ今の HEAD、最初のコミット前なら null（すべて新しい）。git の外は空", () => {
  const { root, paths } = setupProject();
  assert.deepEqual(changedOutsideEdits(paths, 0, new Set(), undefined), { files: [], base: null });
  git(root, "init", "-q");
  write(root, "src/a.ts", CLEAN_CODE);
  assert.deepEqual(changedOutsideEdits(paths, 0, new Set(), null), { files: ["src/a.ts"], base: null });
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  const head = git(root, "rev-parse", "HEAD").trim();
  assert.equal(changedOutsideEdits(paths, 0, new Set(), "0".repeat(40)).base, head);
  assert.equal(changedOutsideEdits(paths, 0, new Set(), undefined).base, head);
});
