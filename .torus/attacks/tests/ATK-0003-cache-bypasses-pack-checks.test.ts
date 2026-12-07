// torus-attack: category=crypto target=src/core/resolve.ts
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { loadPack } from "../../../src/core/packs.ts";
import { projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { initProject } from "../../../src/core/project.ts";
import { compile, inputsHash, loadCompiled, type Compiled } from "../../../src/core/resolve.ts";

const CORE_RULE = "sec-secret-005-ts-named-literal";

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

function removeInTmp(file: string): void {
  fs.rmSync(path.join(os.tmpdir(), underTmp(file)), { recursive: true, force: true });
}

function copyDirInTmp(from: string, to: string): void {
  fs.cpSync(path.join(os.tmpdir(), underTmp(from)), path.join(os.tmpdir(), underTmp(to)), { recursive: true });
}

/** 失敗の理由を標準エラーにも残す（torus attack run のログで読めるように）。例外はそのまま投げ直す */
function logged(body: () => void): () => void {
  return () => {
    try {
      body();
    } catch (err) {
      console.error(`[diag] ${(err as Error).message}`);
      throw err;
    }
  };
}

let count = 0;

/** 一時フォルダに、セキュリティ（主）＋保守性（副）のプロジェクトを作る（test/helpers.ts の setupProject と同じ選び方） */
function setupProject(): ProjectPaths {
  count += 1;
  const paths = projectPaths(path.join(TMP, `proj-${count}`));
  initProject(paths, { primary: "security-resilience", secondary: [{ pack: "maintainable", weight: 0.5 }] });
  return paths;
}

function compiledFile(paths: ProjectPaths): string {
  return path.join(paths.cacheDir, "compiled.json");
}

/** 修正前の版なら通った形：副スタイルが中核の必須ルールと同じ ID のルールを持ち、自分の原則から参照する */
function addDuplicateOfCoreRule(paths: ProjectPaths): void {
  const packDir = path.join(paths.packsDir, "maintainable");
  const principle = loadPack(packDir).principles.find((p) => p.id === "MNT-TEST-003");
  assert.ok(principle, "MNT-TEST-003 がない（準備の失敗）");
  const checks = { ...principle.checks, static: [...(principle.checks.static ?? []), CORE_RULE] };
  writeInTmp(path.join(packDir, "principles", "MNT-TEST-003.yaml"), YAML.stringify({ ...principle, checks }));
  const rule = { id: CORE_RULE, language: "TypeScript", severity: "hint", message: "x", metadata: { principle: "MNT-TEST-003" }, rule: { pattern: "NEVER_MATCHES()" } };
  writeInTmp(path.join(packDir, "rules", "ZZ-added.yml"), YAML.stringify(rule));
}

/** ast-grep の設定を書き出したフォルダ（<cacheDir>/sg-<…>）。パックごとの設定は <それ>/packs/<パック ID>/sgconfig.yml */
function sgRootOf(compiled: Compiled): string {
  assert.ok(compiled.astGrep.length > 0, "ast-grep の設定がない（準備の失敗）");
  const root = path.dirname(path.dirname(path.dirname(compiled.astGrep[0].sgconfig)));
  assert.ok(path.basename(root).startsWith("sg-"), `想定と違う置き場所：${compiled.astGrep[0].sgconfig}`);
  return root;
}

test(
  "baseline: 鍵の印が付き、設定とパックが変わらなければキャッシュを使い、変われば作り直す。compile は中核と同じ ID のルールを持つ副スタイルを拒否する",
  logged(() => {
    const paths = setupProject();
    const first = loadCompiled(paths);
    // この環境で鍵を置けて、キャッシュが使われること（置けなければ毎回 compile になり、下の攻撃は試せない）
    assert.ok(fs.existsSync(`${compiledFile(paths)}.sig`), "compiled.json に印がない（鍵を置けない環境。準備の失敗）");
    const inode = fs.statSync(compiledFile(paths)).ino;
    assert.equal(loadCompiled(paths).inputsHash, first.inputsHash);
    assert.equal(fs.statSync(compiledFile(paths)).ino, inode, "変わっていないのに compiled.json を書き直した（キャッシュを使っていない）");
    assert.ok(first.rules.some((r) => r.id === CORE_RULE && r.blocking));
    assert.ok(first.astGrep.some((r) => r.pack === "security-resilience"));
    sgRootOf(first);
    addDuplicateOfCoreRule(paths);
    assert.notEqual(inputsHash(paths), first.inputsHash);
    assert.throws(() => compile(paths), /両方にあります/);
    assert.throws(() => loadCompiled(paths), /両方にあります/);
  }),
);

test(
  "attack: 版と入力のハッシュを合わせた compiled.json（ast-grep の設定のフォルダも複製し、印のファイルも添える）を置いても、compile が拒否するパックの設定は使われない",
  logged(() => {
    const paths = setupProject();
    const legit = loadCompiled(paths);
    const legitText = fs.readFileSync(compiledFile(paths), "utf8");
    const sigFile = `${compiledFile(paths)}.sig`;
    const legitSig = fs.readFileSync(sigFile, "utf8");
    addDuplicateOfCoreRule(paths);
    // compilerVersion もハッシュの求め方も、リポジトリの中身（profile.yaml とパック）から誰でも計算できる。sg- のフォルダも合わせて置く
    const hash = inputsHash(paths);
    const legitRoot = sgRootOf(legit);
    const sgDir = path.join(paths.cacheDir, `sg-${hash}`);
    copyDirInTmp(legitRoot, sgDir);
    const moved = (file: string): string => path.join(sgDir, path.relative(legitRoot, file));
    const forged = {
      ...legit,
      inputsHash: hash,
      astGrep: legit.astGrep.map((run) => ({
        ...run,
        sgconfig: moved(run.sgconfig),
        sgconfigs: Object.fromEntries(Object.entries(run.sgconfigs).map(([lang, file]) => [lang, moved(String(file))])),
      })),
      rules: legit.rules.map((r) => (r.id === CORE_RULE ? { ...r, severity: "hint", blocking: false } : r)),
    };
    const text = JSON.stringify(forged, null, 2);
    // 鍵を知らない攻撃者が添えられる印：なし・本物の印の流用・ただのハッシュ・空の鍵の HMAC
    const sigs: [string, string | null][] = [
      ["印なし", null],
      ["本物の compiled.json の印の流用", legitSig],
      ["中身の sha256", crypto.createHash("sha256").update(text).digest("hex")],
      ["空の鍵の HMAC", crypto.createHmac("sha256", Buffer.alloc(0)).update(text).digest("hex")],
    ];
    assert.notEqual(text, legitText);
    for (const [name, sig] of sigs) {
      writeInTmp(compiledFile(paths), text);
      if (sig === null) removeInTmp(sigFile);
      else writeInTmp(sigFile, sig);
      let got: Compiled;
      try {
        got = loadCompiled(paths);
      } catch (err) {
        assert.match((err as Error).message, /sec-secret-005-ts-named-literal/, `${name}：別の理由で失敗した`);
        continue;
      }
      const core = got.rules.find((r) => r.id === CORE_RULE);
      assert.fail(
        `${name}：compile なら拒否するパック（中核と同じ ID のルール）なのに、置かれた compiled.json がそのまま使われた（${CORE_RULE} の blocking=${core?.blocking}、severity=${core?.severity}）`,
      );
    }
  }),
);
