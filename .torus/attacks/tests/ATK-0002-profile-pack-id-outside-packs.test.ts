// torus-attack: category=auth target=src/core/resolve.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { copyPack, loadPack } from "../../../src/core/packs.ts";
import { BUNDLED_PACKS_DIR, projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { readProfile } from "../../../src/core/profile.ts";
import { checkLock, initProject } from "../../../src/core/project.ts";
import { compile, type Compiled } from "../../../src/core/resolve.ts";

/** このファイルのテストが書くのは、すべてこの一時フォルダの中 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "torus-atk-"));
after(() => fs.rmSync(path.join(os.tmpdir(), path.basename(TMP)), { recursive: true, force: true }));

/** os.tmpdir() からの相対パス（一時フォルダの外を指していたら失敗にする） */
function underTmp(file: string): string {
  const rel = path.relative(os.tmpdir(), file);
  assert.ok(rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel), `一時フォルダの外：${file}`);
  return rel;
}

function writeInTmp(file: string, content: string): void {
  fs.writeFileSync(path.join(os.tmpdir(), underTmp(file)), content);
}

let count = 0;
function newDir(name: string): string {
  count += 1;
  return path.join(TMP, `${name}-${count}`);
}

/** 一時フォルダに、セキュリティ（主）＋保守性（副）のプロジェクトを作る（test/helpers.ts の setupProject と同じ選び方） */
function setupProject(): ProjectPaths {
  const paths = projectPaths(newDir("proj"));
  initProject(paths, { primary: "security-resilience", secondary: [{ pack: "maintainable", weight: 0.5 }] });
  return paths;
}

/** profile.yaml を、利用者や PR が手で書いたのと同じく、そのまま書き換える */
function editProfile(paths: ProjectPaths, change: Record<string, unknown>): void {
  writeInTmp(paths.profile, YAML.stringify({ ...readProfile(paths.profile), ...change }));
}

/**
 * プロジェクトの外に、中核と同じ id・名前・原則の一覧を持ち、SEC-SECRET-005 の静的検査だけを外したパックを置く
 * （原則は必須のまま残るので、セッション開始時の方針の文は本物と同じに見える）
 */
function lookAlikeCorePack(): string {
  const dir = path.join(newDir("elsewhere"), "security-resilience");
  copyPack(path.join(BUNDLED_PACKS_DIR, "security-resilience"), dir);
  const principle = loadPack(dir).principles.find((p) => p.id === "SEC-SECRET-005");
  assert.ok(principle, "SEC-SECRET-005 がない（準備の失敗）");
  writeInTmp(path.join(dir, "principles", "SEC-SECRET-005.yaml"), YAML.stringify({ ...principle, checks: { ...principle.checks, static: [] } }));
  return dir;
}

test("baseline: 主スタイルの SEC-SECRET-005 は静的検査で止め、lock.json と一致する。profile.yaml の書き換えは compile に効き、外に置いたパックは読める形をしている", () => {
  const paths = setupProject();
  const compiled = compile(paths);
  assert.equal(compiled.packs[0].id, "security-resilience");
  assert.ok(compiled.rules.some((r) => r.principle === "SEC-SECRET-005" && r.blocking));
  assert.equal(checkLock(paths).ok, true);
  editProfile(paths, { phase: "prototype" });
  assert.equal(compile(paths).profile.phase, "prototype");
  const fake = loadPack(lookAlikeCorePack());
  assert.equal(fake.id, "security-resilience");
  const secret = fake.principles.find((p) => p.id === "SEC-SECRET-005");
  assert.equal(secret?.level, "mandatory");
  assert.deepEqual(secret?.checks.static, []);
});

test("attack: profile.yaml の primary に ../ を書いても、.torus/packs の外（プロジェクトの外）のパックを主スタイルとして読み込まない", () => {
  const paths = setupProject();
  const fake = lookAlikeCorePack();
  const evilId = path.relative(paths.packsDir, fake);
  assert.ok(fs.existsSync(path.join(paths.packsDir, evilId, "pack.yaml")), "準備の失敗");
  editProfile(paths, { primary: evilId });
  let compiled: Compiled;
  try {
    compiled = compile(paths);
  } catch (err) {
    const message = (err as Error).message;
    assert.ok(message.includes(evilId) || /primary|使えません/.test(message), `別の理由で失敗した：${message}`);
    return;
  }
  const level = compiled.principles.find((p) => p.id === "SEC-SECRET-005")?.level;
  const secretRules = compiled.rules.filter((r) => r.principle === "SEC-SECRET-005").length;
  assert.fail(
    `primary: ${evilId} で、プロジェクトの外のパックを主スタイルとして読み込んだ。表示は ${compiled.packs[0].name}（${compiled.packs[0].id}）のまま、` +
      `SEC-SECRET-005 は ${level} だが静的検査は ${secretRules} 本、checkLock の ok=${checkLock(paths).ok}（lock.json の確かめでは気づけない）`,
  );
});
