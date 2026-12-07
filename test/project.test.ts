import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SymlinkError } from "../src/core/paths.ts";
import { checkLock, setStyle } from "../src/core/project.ts";
import { compile } from "../src/core/resolve.ts";
import { setupProject, tmpDir } from "./helpers.ts";

/** プロジェクトの外に置いた、読まれてはいけないファイルの中身の目印 */
const OUTSIDE_MARKER = "outside-only-marker";

test("style set のパック ID に ../ があると、profile.yaml を書く前にエラーにする", () => {
  const { paths } = setupProject();
  const before = fs.readFileSync(paths.profile, "utf8");
  assert.throws(() => setStyle(paths, { primary: "../outside" }), /パック \.\.\/outside は使えません/);
  assert.equal(fs.readFileSync(paths.profile, "utf8"), before);
});

test("lock.json のキーに ../ があれば、外のフォルダを読まずに問題として知らせる", () => {
  const { paths } = setupProject();
  const lock = JSON.parse(fs.readFileSync(paths.lock, "utf8"));
  lock.packs["../../outside"] = { version: "0.0.0", hash: "0" };
  fs.writeFileSync(paths.lock, JSON.stringify(lock));
  const status = checkLock(paths);
  assert.equal(status.ok, false);
  assert.ok(status.problems.some((p) => p.startsWith("../../outside: パック ID として使えない名前です")), status.problems.join("\n"));
});

test("profile.yaml がシンボリックリンクなら、リンクの先を読まず、その中身をエラーの文に出さない", () => {
  const { paths } = setupProject();
  const outside = path.join(tmpDir(), "secret.yaml");
  fs.writeFileSync(outside, `primary: ${OUTSIDE_MARKER}\n`);
  fs.rmSync(paths.profile);
  fs.symlinkSync(outside, paths.profile);
  assert.throws(
    () => compile(paths),
    // torus-allow MNT-ERR-007: 種類は instanceof で判別している。文はリンク先の中身が漏れていないことだけを確かめる
    (err: Error) => err instanceof SymlinkError && err.file === paths.profile && !err.message.includes(OUTSIDE_MARKER),
  );
});

test("lock.json がシンボリックリンクなら、リンクの先を読まず、その中身を問題の文に出さない", () => {
  const { paths } = setupProject();
  const outside = path.join(tmpDir(), "secret.json");
  fs.writeFileSync(outside, JSON.stringify({ packs: { [OUTSIDE_MARKER]: { version: "0.0.0", hash: "0" } } }));
  fs.rmSync(paths.lock);
  fs.symlinkSync(outside, paths.lock);
  const status = checkLock(paths);
  assert.equal(status.ok, false);
  assert.ok(status.problems.some((p) => p.includes("lock.json がシンボリックリンクです")), status.problems.join("\n"));
  assert.ok(status.problems.every((p) => !p.includes(OUTSIDE_MARKER)), status.problems.join("\n"));
});
