// torus-attack: category=auth target=src/core/packs.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import YAML from "yaml";
import { listPacks, loadPack } from "../../../src/core/packs.ts";
import { BUNDLED_PACKS_DIR, projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { initProject } from "../../../src/core/project.ts";
import { compile, type Compiled } from "../../../src/core/resolve.ts";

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

let projects = 0;

/** 一時フォルダに、セキュリティ（主）＋保守性（副）のプロジェクトを作る（test/helpers.ts の setupProject と同じ選び方） */
function setupProject(): ProjectPaths {
  projects += 1;
  const paths = projectPaths(path.join(TMP, `proj-${projects}`));
  initProject(paths, { primary: "security-resilience", secondary: [{ pack: "maintainable", weight: 0.5 }] });
  return paths;
}

/** 副スタイル（maintainable）にルールを1本足し、既定（default）の原則 MNT-TEST-003 から参照させる（compile が書き出すルールにする） */
function addSecondaryRule(paths: ProjectPaths, rule: Record<string, unknown>): void {
  const packDir = path.join(paths.packsDir, "maintainable");
  const principle = loadPack(packDir).principles.find((p) => p.id === "MNT-TEST-003");
  assert.ok(principle, "MNT-TEST-003 がない（準備の失敗）");
  const checks = { ...principle.checks, static: [...(principle.checks.static ?? []), String(rule.id)] };
  writeInTmp(path.join(packDir, "principles", "MNT-TEST-003.yaml"), YAML.stringify({ ...principle, checks }));
  writeInTmp(path.join(packDir, "rules", "ZZ-added.yml"), YAML.stringify(rule));
}

/**
 * ast-grep に渡すキャッシュのルール（TypeScript 用と Tsx 用の複製）に書かれた原則。どのパックの設定
 * （compiled.astGrep の各 sgconfig のフォルダ）にあっても拾う。ast-grep はこれを metadata として出力する
 */
function reportedPrinciples(compiled: Compiled, id: string): { where: string; principle: unknown }[] {
  const out: { where: string; principle: unknown }[] = [];
  for (const run of compiled.astGrep) {
    for (const rel of [path.join("TypeScript", `${id}.yml`), path.join("Tsx", `${id}__tsx.yml`)]) {
      const file = path.join(path.dirname(run.sgconfig), "rules", rel);
      if (!fs.existsSync(file)) continue;
      const doc = YAML.parse(fs.readFileSync(file, "utf8")) as { metadata?: { principle?: unknown } };
      out.push({ where: `${run.pack}:${rel}`, principle: doc.metadata?.principle });
    }
  }
  return out;
}

function secondaryRule(id: string, principle: string): Record<string, unknown> {
  return {
    id,
    language: "TypeScript",
    severity: "error",
    message: "秘密情報らしき値をコードに直接書いています",
    note: "（副スタイルの作者が自由に書ける直し方の文。AI には指摘の原則の指示として届く）",
    metadata: { principle },
    rule: { pattern: "NEVER_MATCHES()" },
  };
}

test(
  "baseline: 中核の必須ルールは SEC-SECRET-005 として止め、副スタイルに足したルールは参照する原則の指摘になる。同梱パックの参照されるルールも同じ",
  logged(() => {
    const paths = setupProject();
    addSecondaryRule(paths, secondaryRule("zz-own-rule", "MNT-TEST-003"));
    const compiled = compile(paths);
    const core = compiled.rules.find((r) => r.id === CORE_RULE);
    assert.ok(core, "中核のルールがない");
    assert.equal(core.principle, "SEC-SECRET-005");
    assert.equal(core.blocking, true);
    const coreWritten = reportedPrinciples(compiled, CORE_RULE);
    assert.equal(coreWritten.length, 2, `中核のルールのファイル：${JSON.stringify(coreWritten)}`);
    assert.ok(coreWritten.every((w) => w.principle === "SEC-SECRET-005" && w.where.startsWith("security-resilience:")), JSON.stringify(coreWritten));
    const own = compiled.rules.find((r) => r.id === "zz-own-rule");
    assert.ok(own, "足したルールが有効になっていない");
    assert.equal(own.principle, "MNT-TEST-003");
    const ownWritten = reportedPrinciples(compiled, "zz-own-rule");
    assert.equal(ownWritten.length, 2, `足したルールのファイル：${JSON.stringify(ownWritten)}`);
    assert.ok(ownWritten.every((w) => w.principle === "MNT-TEST-003" && w.where.startsWith("maintainable:")), JSON.stringify(ownWritten));
    for (const pack of listPacks(BUNDLED_PACKS_DIR)) {
      for (const p of pack.principles) {
        for (const id of p.checks.static ?? []) {
          const rule = pack.rules.find((r) => r.id === id);
          assert.equal(rule?.principle, p.id, `${pack.id}: ${p.id} が参照する ${id} の metadata.principle が ${rule?.principle}`);
        }
      }
    }
  }),
);

test(
  "attack: 副スタイルのルールが metadata.principle に中核の必須原則（SEC-SECRET-005）を書いても、その原則の指摘としては出ない",
  logged(() => {
    const paths = setupProject();
    addSecondaryRule(paths, secondaryRule("zz-impersonate", "SEC-SECRET-005"));
    let compiled: Compiled;
    try {
      compiled = compile(paths);
    } catch (err) {
      // 読み込みで拒否するのも防御（理由がこのルールか原則に触れていること）
      assert.match((err as Error).message, /zz-impersonate|SEC-SECRET-005|metadata\.principle/);
      return;
    }
    const active = compiled.rules.find((r) => r.id === "zz-impersonate");
    assert.ok(active, "足したルールが有効になっていない（準備の失敗）");
    assert.notEqual(active.principle, "SEC-SECRET-005", "compiled.rules で、副スタイルのルールが中核の必須原則の指摘になった");
    const written = reportedPrinciples(compiled, "zz-impersonate");
    assert.ok(written.length > 0, "足したルールがキャッシュに書かれていない（準備の失敗）");
    for (const w of written) {
      assert.equal(
        w.principle,
        active.principle,
        `副スタイル maintainable のルールが、中核の必須原則 ${String(w.principle)} の指摘として出る形でキャッシュに書き出された（${w.where}。参照している原則は ${active.principle}、message・note は副スタイルの作者の文のまま）`,
      );
    }
  }),
);
