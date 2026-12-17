import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../scripts/repository-naming.ts", import.meta.url));

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "torus-code-naming-"));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=", "-c", "user.name=Test Fixture",
      "-c", "user.email=fixture@example.invalid", ...args], { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init");
  function write(file: string, value: string) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), value);
  }
  return { root, write, git, commit() { git("add", "--all"); git("commit", "-m", "Synthetic source"); },
    scan(cwd = root) { return spawnSync(process.execPath, [entry], { cwd, env, encoding: "utf8" }); },
    cleanup() { rmSync(root, { recursive: true, force: true }); } };
}

test("reports deterministic naming observations for committed declarations and recomputes after a commit", () => {
  const repo = fixture();
  try {
    repo.write("src/prepare.ts", "export function orderPrepare() {}\nconst order_limit = 10;\n");
    repo.write("src/dispatch.js", "export function orderDispatch() {}\norderDispatch();\n");
    repo.write("src/other.ts", "export class ScheduleMaker {}\n");
    repo.commit();
    const first = repo.scan();
    assert.equal(first.status, 0, first.stderr);
    const report = JSON.parse(first.stdout);
    assert.equal(report.commit, repo.git("rev-parse", "HEAD"));
    assert.equal(report.files, 3);
    assert.equal(report.definitions, 4, "a call is not another definition");
    assert.deepEqual(report.prefixes, [{ key: "order", count: 3, examples: [
      { file: "src/dispatch.js", line: 1 }, { file: "src/prepare.ts", line: 1 },
    ] }]);
    assert.deepEqual(report.styles.map((row: { key: string; count: number }) => [row.key, row.count]), [
      ["lowerCamel", 2], ["UpperCamel", 1], ["lower_snake", 1],
    ]);
    repo.write("src/dispatch.js", "export function sendPackage() {}\n");
    repo.write("src/new.ts", "export function orderReview() {}\n");
    assert.equal(repo.scan().stdout, first.stdout, "uncommitted or untracked input is deliberately outside the snapshot");
    repo.commit();
    const second = repo.scan();
    assert.equal(second.status, 0, second.stderr);
    const updated = JSON.parse(second.stdout);
    assert.notEqual(updated.commit, report.commit);
    assert.deepEqual(updated.prefixes[0].examples, [{ file: "src/new.ts", line: 1 }, { file: "src/prepare.ts", line: 1 }]);
    assert.equal(repo.scan().stdout, second.stdout);
  } finally { repo.cleanup(); }
});

test("excludes hidden, generated, and selected sensitive-looking paths and never follows a tracked symlink", () => {
  const repo = fixture();
  try {
    repo.write("src/one.ts", "export const dailyReport = 2;\n");
    for (const file of [".local/sample.ts", "dist/output.js", "src/secrets/sample.ts"]) {
      repo.write(file, "export const dailySample = 3;\n");
    }
    if (process.platform !== "win32") symlinkSync("../dist/output.js", path.join(repo.root, "src/link.ts"));
    repo.commit();
    const result = repo.scan();
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.files, 1);
    assert.equal(output.definitions, 1);
    assert.deepEqual(output.prefixes, []);
    assert.doesNotMatch(result.stdout, /\.local|output|secrets|link\.ts|daily/);
    const sub = repo.scan(path.join(repo.root, "src"));
    assert.equal(sub.status, 1);
    assert.equal(sub.stdout, "");
    assert.match(sub.stderr, /checkout root/);
  } finally { repo.cleanup(); }
});

test("bounded preview fails without emitting partial results", () => {
  const repo = fixture();
  try {
    repo.write("src/normal.ts", "export const normalName = 1;\n");
    repo.write("src/large.ts", "//\n" + " ".repeat(128 * 1024));
    repo.commit();
    const result = repo.scan();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /source size limit/);
  } finally { repo.cleanup(); }
});
