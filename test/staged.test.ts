import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckResult } from "../src/core/checker.ts";
import { checkStaged, stagedLineRanges } from "../src/core/staged.ts";
import { CLEAN_CODE, git, setupProject, SQL_VIOLATION, write } from "./helpers.ts";

/** SEC-INJ-002（SQL の埋め込み）の指摘を「ファイル:行」で並べる */
function injAt(result: CheckResult): string[] {
  return result.findings
    .filter((f) => f.principle === "SEC-INJ-002")
    .map((f) => `${f.file}:${f.line}`)
    .sort();
}

const ADDED_VIOLATION = "\nexport function other(db: Db, n: string) {\n  return db.query(`DELETE FROM t WHERE n = ${n}`);\n}\n";

test("checkStaged：ステージした中身を検査し、作業ツリーにしかない変更と追跡していないファイルは見ない", () => {
  const { root, paths, compiled } = setupProject();
  git(root, "init", "-q");
  write(root, "src/add.ts", CLEAN_CODE);
  git(root, "add", "src/add.ts");
  git(root, "commit", "-q", "-m", "first");

  // 違反をステージしてから、作業ツリーの側だけ直す → コミットされるのは違反のほう
  write(root, "src/repo.ts", SQL_VIOLATION);
  git(root, "add", "src/repo.ts");
  write(root, "src/repo.ts", CLEAN_CODE);
  // 作業ツリーにしかない違反と、追跡していないファイルの違反は、コミットされないので見ない
  write(root, "src/add.ts", CLEAN_CODE + SQL_VIOLATION);
  write(root, "src/scratch.ts", SQL_VIOLATION);

  const result = checkStaged(paths, compiled);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(injAt(result), ["src/repo.ts:2"]);
  assert.equal(result.filesScanned, 1);
});

test("checkStaged：HEAD から変えた行の指摘だけを返す。最初のコミット前は、ステージしたものすべてを見る", () => {
  const { root, paths, compiled } = setupProject();
  git(root, "init", "-q");
  write(root, "src/a.ts", SQL_VIOLATION);
  git(root, "add", "src/a.ts");
  assert.deepEqual(injAt(checkStaged(paths, compiled)), ["src/a.ts:2"], "最初のコミット前");
  git(root, "commit", "-q", "-m", "first");

  // 既存の違反は残したまま、新しい違反を足してステージする
  write(root, "src/a.ts", SQL_VIOLATION + ADDED_VIOLATION);
  git(root, "add", "src/a.ts");
  assert.deepEqual(stagedLineRanges(root, "src/a.ts"), [[4, 7]]);
  assert.deepEqual(injAt(checkStaged(paths, compiled)), ["src/a.ts:6"]);
});

test("checkStaged：torus-allow も、ステージした中身から読む", () => {
  const { root, paths, compiled } = setupProject();
  git(root, "init", "-q");
  const allowed =
    "export function find(db: Db, id: string) {\n" +
    "  // torus-allow SEC-INJ-002: 固定の値だけを渡す\n" +
    "  return db.query(`SELECT * FROM users WHERE id = ${id}`);\n" +
    "}\n";
  write(root, "src/a.ts", allowed);
  git(root, "add", "src/a.ts");
  write(root, "src/a.ts", SQL_VIOLATION); // 作業ツリーでは、例外のコメントを消してある
  const result = checkStaged(paths, compiled);
  assert.deepEqual(injAt(result), []);
  assert.deepEqual(
    result.waived.map((w) => `${w.finding.file}:${w.finding.line} ${w.reason}`),
    ["src/a.ts:3 固定の値だけを渡す"],
  );
});

test("checkStaged：日本語や [ ] を含むファイル名でも、そのファイル自身の変更行で判断する", () => {
  const { root, paths, compiled } = setupProject();
  git(root, "init", "-q");
  write(root, "pages/[id].ts", SQL_VIOLATION);
  write(root, "pages/i.ts", CLEAN_CODE);
  write(root, "src/設計.ts", CLEAN_CODE);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  // [id].ts は違反のない行だけを足す。i.ts は全体を書き換える（[id] をパターンとして読むと、i.ts の変更行が混ざる）
  write(root, "pages/[id].ts", SQL_VIOLATION + "export const n = 1;\n");
  write(root, "pages/i.ts", "x;\n".repeat(10));
  write(root, "src/設計.ts", SQL_VIOLATION);
  git(root, "add", "-A");
  assert.deepEqual(injAt(checkStaged(paths, compiled)), ["src/設計.ts:2"]);
});

test("checkStaged：git の外では、検査できたことにせずエラーを返す", () => {
  const { paths, compiled } = setupProject();
  const result = checkStaged(paths, compiled);
  assert.deepEqual(result.findings, []);
  assert.ok(result.errors.some((e) => e.includes("git リポジトリではない")), result.errors.join("\n"));
});
