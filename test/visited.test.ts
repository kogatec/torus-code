import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cleanupVisited, rememberProject, visitedProjects } from "../src/core/visited.ts";
import { tmpDir } from "./helpers.ts";

function sessionsDir(home: string): string {
  return path.join(home, ".torus-code", "sessions");
}

test("rememberProject / visitedProjects：記録した順に重複なく返す。セッションごとに分け、壊れた行は飛ばす", () => {
  const home = tmpDir();
  assert.deepEqual(visitedProjects(home, "s1"), []);
  rememberProject(home, "s1", "/a");
  rememberProject(home, "s1", "/b");
  rememberProject(home, "s1", "/a");
  assert.deepEqual(visitedProjects(home, "s1"), ["/a", "/b"]);
  assert.deepEqual(visitedProjects(home, "s2"), []);
  const file = path.join(sessionsDir(home), "s1.jsonl");
  assert.equal(fs.readFileSync(file, "utf8"), '"/a"\n"/b"\n', "同じプロジェクトは1回だけ書く");
  fs.appendFileSync(file, "壊れた行\n" + JSON.stringify("/c") + "\n");
  assert.deepEqual(visitedProjects(home, "s1"), ["/a", "/b", "/c"]);
});

test("rememberProject：セッション ID の記号は _ に置き換わる（記録の置き場所の外へたどれない）", () => {
  const home = tmpDir();
  rememberProject(home, "../../evil", "/a");
  assert.deepEqual(fs.readdirSync(sessionsDir(home)), ["______evil.jsonl"]);
});

test("cleanupVisited：古い記録だけを消す。記録がなくても動く", () => {
  const home = tmpDir();
  rememberProject(home, "old", "/a");
  rememberProject(home, "new", "/b");
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  fs.utimesSync(path.join(sessionsDir(home), "old.jsonl"), tenDaysAgo, tenDaysAgo);
  cleanupVisited(home);
  assert.deepEqual(fs.readdirSync(sessionsDir(home)), ["new.jsonl"]);
  cleanupVisited(tmpDir());
});
