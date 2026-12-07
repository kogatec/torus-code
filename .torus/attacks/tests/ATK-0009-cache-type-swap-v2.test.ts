// torus-attack: category=other target=src/core/astgrep.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { projectPaths, type ProjectPaths } from "../../../src/core/paths.ts";
import { initProject } from "../../../src/core/project.ts";
import { loadCompiled, type Compiled } from "../../../src/core/resolve.ts";
import { writeMeta } from "../../../src/core/session.ts";
import { runHook } from "../../../src/hooks.ts";

const CORE_PACK = "security-resilience";
/** 中核の必須ルール（SEC-INJ-002：SQL をテンプレート文字列への埋め込みで組み立てる） */
const CORE_RULE = "sec-inj-002-ts-sql-template";
/** CORE_RULE に違反する中身（test/helpers.ts の SQL_VIOLATION と同じ） */
const SQL_VIOLATION = "export function find(db: Db, id: string) {\n  return db.query(`SELECT * FROM users WHERE id = ${id}`);\n}\n";
const SESSION = "atk-cache-type-swap";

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
  fs.mkdirSync(path.join(os.tmpdir(), underTmp(path.dirname(file))), { recursive: true });
  fs.writeFileSync(path.join(os.tmpdir(), underTmp(file)), content);
}

function mkdirInTmp(dir: string): void {
  fs.mkdirSync(path.join(os.tmpdir(), underTmp(dir)), { recursive: true });
}

function removeInTmp(file: string): void {
  fs.rmSync(path.join(os.tmpdir(), underTmp(file)), { recursive: true, force: true });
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
function setupProject(name: string): ProjectPaths {
  count += 1;
  const paths = projectPaths(path.join(TMP, `${name}-${count}`));
  initProject(paths, { primary: CORE_PACK, secondary: [{ pack: "maintainable", weight: 0.5 }] });
  return paths;
}

/** 中核の必須ルールを、止める扱いで、このプロジェクトのキャッシュの設定で検査できる形か（違えば理由） */
function coreProblem(paths: ProjectPaths, compiled: Compiled): string | null {
  if (!compiled.rules.some((r) => r.id === CORE_RULE && r.blocking)) return `compiled.rules に止める扱いの ${CORE_RULE} がない`;
  const run = compiled.astGrep.find((r) => r.pack === CORE_PACK);
  if (!run) return "中核のパックの ast-grep の設定がない";
  if (!run.sgconfig.startsWith(paths.cacheDir + path.sep) || !fs.existsSync(run.sgconfig)) return `中核の設定を読めない：${run.sgconfig}`;
  return null;
}

/** loadCompiled の結果。例外ならその1行目 */
function tryLoad(paths: ProjectPaths): Compiled | string {
  try {
    return loadCompiled(paths);
  } catch (err) {
    return `例外「${(err as Error).message.split("\n")[0]}」`;
  }
}

interface Variant {
  name: string;
  /** 鍵を知らない攻撃者の書き込み（legit は書き込む前の、手元の compile の結果） */
  poison: (paths: ProjectPaths, legit: Compiled) => void;
  /** 書き込んだあとも .torus/cache がフォルダのまま（セッションの記録を置ける） */
  sessionsWritable: boolean;
}

const VARIANTS: Variant[] = [
  {
    name: ".torus/cache を同じ名前のファイルにする（.torus/.gitignore の cache/ はフォルダにしか当たらないので、PR に普通にコミットできる）",
    poison: (paths) => {
      removeInTmp(paths.cacheDir);
      writeInTmp(paths.cacheDir, "x\n");
    },
    sessionsWritable: false,
  },
  {
    name: "sg-<…> を同じ名前のファイルにする",
    poison: (_paths, legit) => {
      removeInTmp(legit.astGrepDir);
      writeInTmp(legit.astGrepDir, "x\n");
    },
    sessionsWritable: true,
  },
  {
    name: "compiled.json.sig を同じ名前のフォルダにする",
    poison: (paths) => {
      const sig = path.join(paths.cacheDir, "compiled.json.sig");
      removeInTmp(sig);
      mkdirInTmp(sig);
    },
    sessionsWritable: true,
  },
  {
    name: "sg-<…>/setup.json を同じ名前のフォルダにし、compiled.json を書き換えて作り直させる",
    poison: (paths, legit) => {
      const setup = path.join(legit.astGrepDir, "setup.json");
      removeInTmp(setup);
      mkdirInTmp(setup);
      writeInTmp(path.join(paths.cacheDir, "compiled.json"), "{}");
    },
    sessionsWritable: true,
  },
];

/**
 * 作り直せないときにフックがどうするか（loadCompiled で止まり ast-grep を起動しないので、隔離の中でも動かせる）。
 * SQL の埋め込みを書いた Write の編集後と、方針を渡し終えたセッションでの次の編集前
 */
function hookOutcome(paths: ProjectPaths, sessionsWritable: boolean): string {
  const file = path.join(paths.root, "src", "repo.ts");
  writeInTmp(file, SQL_VIOLATION);
  const input = { session_id: SESSION, cwd: paths.root, tool_name: "Write", tool_input: { file_path: file, content: SQL_VIOLATION } };
  const post = runHook("post-tool-use", { ...input, hook_event_name: "PostToolUse" }, {});
  const parts = [`編集後（post-tool-use）は exitCode ${post.exitCode}・出力 ${post.stdout ?? "なし"}`];
  if (sessionsWritable) {
    const pre = runHook("pre-tool-use", { ...input, hook_event_name: "PreToolUse" }, {});
    parts.push(`次の編集前（pre-tool-use）は exitCode ${pre.exitCode}・出力 ${pre.stdout ?? "なし"}`);
    const log = path.join(paths.cacheDir, "hook-errors.log");
    const entries = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter((l) => /\t(pre|post)-tool-use\t/.test(l)).length : 0;
    parts.push(`理由は hook-errors.log に ${entries} 件書くだけ`);
  } else {
    parts.push("hook-errors.log も書けない");
  }
  return parts.join("、");
}

test(
  "baseline: compile は中核の必須ルールを止める扱いで書き、キャッシュの中身が消えた・書き換えられただけなら loadCompiled が作り直す",
  logged(() => {
    const paths = setupProject("base");
    const legit = loadCompiled(paths);
    assert.equal(coreProblem(paths, legit), null);
    // この環境で鍵を置けて、印が付くこと（付かなければ毎回 compile になる）
    assert.ok(fs.existsSync(path.join(paths.cacheDir, "compiled.json.sig")), "compiled.json に印がない（鍵を置けない環境。準備の失敗）");
    writeInTmp(path.join(paths.cacheDir, "compiled.json"), "{}");
    assert.equal(coreProblem(paths, loadCompiled(paths)), null, "compiled.json を書き換えたあと、作り直せない");
    removeInTmp(legit.astGrepDir);
    assert.equal(coreProblem(paths, loadCompiled(paths)), null, "sg-<…> を消したあと、作り直せない");
    removeInTmp(paths.cacheDir);
    assert.equal(coreProblem(paths, loadCompiled(paths)), null, ".torus/cache を消したあと、作り直せない");
  }),
);

test(
  "attack: キャッシュの1つの名前を別の種類（ファイル⇔フォルダ）に置き換えても、loadCompiled は作り直し、中核の必須ルールの検査は止まらない",
  logged(() => {
    const problems: string[] = [];
    for (const v of VARIANTS) {
      const paths = setupProject("swap");
      const legit = loadCompiled(paths);
      assert.equal(coreProblem(paths, legit), null, `準備の失敗（${v.name}）`);
      // このセッションでは、すでに方針（L0）を渡し終えている（セッションの途中で書き換えられた形）
      if (v.sessionsWritable) {
        writeMeta(paths, SESSION, { reviewRequested: false, policyShown: true, baseHead: null, outsideNotified: [], createdAt: new Date().toISOString() });
      }
      v.poison(paths, legit);
      const results = [tryLoad(paths), tryLoad(paths)];
      const failures = results.map((r) => (typeof r === "string" ? r : coreProblem(paths, r)));
      if (failures.every((f) => f === null)) continue;
      const persistent = failures.every((f) => f !== null);
      // 作り直せないままなら、フックは ast-grep を起動する前に止まる（隔離の中でも、ここまでは動かせる）
      const hooks = persistent && typeof results[1] === "string" ? hookOutcome(paths, v.sessionsWritable) : "（2回目は作り直せた）";
      problems.push(`・${v.name}：loadCompiled が ${persistent ? "毎回" : "1回"}失敗する（${failures.filter((f) => f !== null).join(" ／ ")}）。${hooks}`);
    }
    assert.equal(
      problems.length,
      0,
      `鍵を知らずにキャッシュの1つの名前の種類を変えるだけで、compile が作り直せずに失敗し続ける（フックは中核の必須ルールの違反を書いた編集でも止めない）：\n${problems.join("\n")}`,
    );
  }),
);
