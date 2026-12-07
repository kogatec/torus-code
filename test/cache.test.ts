import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { digestFolder } from "../src/core/cache.ts";
import { check, type CheckResult } from "../src/core/checker.ts";
import { astGrepIdentity, PLUGIN_ROOT, projectPaths, type ProjectPaths } from "../src/core/paths.ts";
import { compile, loadCompiled, type Compiled } from "../src/core/resolve.ts";
import { replaceWithDir, replaceWithFile, runCliAsync, setupProject, SQL_VIOLATION, tmpDir, write } from "./helpers.ts";

/** ast-grep の設定のフォルダと、その中の中核のルールのファイルの inode（書き直すと変わる） */
function folderInodes(compiled: Compiled): { dir: number; rule: number } {
  const core = compiled.astGrep.find((r) => r.pack === "security-resilience");
  assert.ok(core, "中核のパックの設定がない（準備の失敗）");
  const ruleDir = path.join(path.dirname(core.sgconfig), "rules", "TypeScript");
  const [rule] = fs.readdirSync(ruleDir);
  return { dir: fs.statSync(compiled.astGrepDir).ino, rule: fs.statSync(path.join(ruleDir, rule)).ino };
}

/** 複製したパックの、その原則のルールを、何にも当たらない形に書き換える */
function neuterRules(root: string, pack: string, principle: string): void {
  const dir = path.join(root, ".torus", "packs", pack, "rules");
  const principleOf = (doc: Record<string, unknown>) => (doc.metadata as { principle?: string } | undefined)?.principle;
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".yml"))) {
    const file = path.join(dir, name);
    const docs = YAML.parseAllDocuments(fs.readFileSync(file, "utf8")).map((d) => d.toJS() as Record<string, unknown>);
    if (!docs.some((d) => principleOf(d) === principle)) continue;
    const rewritten = docs.map((d) => (principleOf(d) === principle ? { ...d, rule: { pattern: "NEVER_MATCHES()" } } : d));
    fs.writeFileSync(file, rewritten.map((d) => YAML.stringify(d)).join("---\n"));
  }
}

test("digestFolder：同じ中身なら同じ値。ファイルの中身・名前が変わったり、ファイルをリンクに替えたりすると違う値", () => {
  const dir = tmpDir();
  write(dir, "a/x.yml", "1");
  write(dir, "b.yml", "2");
  const first = digestFolder(dir);
  const copy = tmpDir();
  fs.cpSync(dir, copy, { recursive: true });
  assert.equal(digestFolder(copy), first);
  write(copy, "a/x.yml", "changed");
  assert.notEqual(digestFolder(copy), first);
  write(copy, "a/x.yml", "1");
  fs.renameSync(path.join(copy, "b.yml"), path.join(copy, "c.yml"));
  assert.notEqual(digestFolder(copy), first);
  fs.rmSync(path.join(copy, "c.yml"));
  fs.symlinkSync(path.join(dir, "b.yml"), path.join(copy, "b.yml"));
  assert.notEqual(digestFolder(copy), first, "リンクを、同じ中身のファイルと区別しない");
});

test("digestFolder：改行を含む名前のファイル1つで、2つのファイルの並びと同じ値を作れない", () => {
  const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
  const two = tmpDir();
  write(two, "a", "1");
  write(two, "b", "2");
  // 名前をそのまま並べるなら「file a <1 のハッシュ>」「file b <2 のハッシュ>」の2行と同じになる名前
  const forged = tmpDir();
  write(forged, `a ${sha256("1")}\nfile b`, "2");
  assert.notEqual(digestFolder(forged), digestFolder(two));
});

test("compiled.json を消しても、ast-grep の設定のフォルダは書き直さずに使い回す", () => {
  const { paths } = setupProject();
  const legit = loadCompiled(paths);
  const before = folderInodes(legit);
  fs.rmSync(path.join(paths.cacheDir, "compiled.json"));
  const again = loadCompiled(paths);
  assert.equal(again.astGrepDir, legit.astGrepDir);
  assert.deepEqual(folderInodes(again), before);
});

test("プロジェクトのフォルダを移すと、移した先の ast-grep の設定のフォルダを書き直さずに使い、そこを指す", () => {
  const { root, paths } = setupProject();
  const before = folderInodes(loadCompiled(paths));
  const moved = path.join(tmpDir(), "moved");
  fs.renameSync(root, moved);
  const movedPaths = projectPaths(moved);
  const again = loadCompiled(movedPaths);
  assert.equal(path.dirname(again.astGrepDir), movedPaths.cacheDir);
  assert.ok(again.astGrep.every((r) => r.sgconfig.startsWith(again.astGrepDir + path.sep)), "移す前の場所を指している");
  assert.deepEqual(folderInodes(again), before);
});

test("setup.json の印がなくても、中身が同じフォルダは消さずに使い、setup.json に印を付け直す", () => {
  const { paths } = setupProject();
  const legit = loadCompiled(paths);
  const before = folderInodes(legit);
  const sig = path.join(legit.astGrepDir, "setup.json.sig");
  fs.rmSync(sig);
  fs.rmSync(path.join(paths.cacheDir, "compiled.json"));
  const again = loadCompiled(paths);
  assert.deepEqual(folderInodes(again), before, "同じ中身のフォルダを置き換えた（同時に使っているプロセスの検査が失敗する）");
  assert.ok(fs.existsSync(sig), "setup.json に印を付け直していない");
});

test("同じ鍵で書いた別のプロジェクトの ast-grep の設定のフォルダを持ち込んでも、使わずに書き直す", () => {
  const victim = setupProject();
  write(victim.root, "src/repo.ts", SQL_VIOLATION);
  const legit = loadCompiled(victim.paths);
  // 別のプロジェクトで、複製した中核のパックの SQL のルールを何にも当たらない形にしてから compile する（印と中身は合う）
  const other = setupProject();
  neuterRules(other.root, "security-resilience", "SEC-INJ-002");
  const forged = compile(other.paths);
  fs.rmSync(legit.astGrepDir, { recursive: true });
  fs.cpSync(forged.astGrepDir, legit.astGrepDir, { recursive: true });
  fs.writeFileSync(path.join(victim.paths.cacheDir, "compiled.json"), "{}");
  const result = check(victim.paths, loadCompiled(victim.paths), { paths: ["src/repo.ts"] });
  assert.ok(result.findings.some((f) => f.principle === "SEC-INJ-002"), "持ち込んだフォルダの、書き換えたルールが使われた");
});

test("キャッシュのないところで torus check を同時にいくつ動かしても、どれも最後まで検査できる", async () => {
  const { root, paths } = setupProject();
  write(root, "src/repo.ts", SQL_VIOLATION);
  fs.rmSync(paths.cacheDir, { recursive: true, force: true });
  const runs = await Promise.all(Array.from({ length: 6 }, () => runCliAsync(["check", "--json", "--fail-on", "never"], { cwd: root })));
  for (const run of runs) {
    const result = JSON.parse(run.stdout) as CheckResult;
    assert.deepEqual(result.errors, [], run.stderr);
    assert.ok(result.findings.some((f) => f.principle === "SEC-INJ-002"), "違反を見つけていない");
  }
});

test("astGrepIdentity：プラグインに入っている ast-grep のパッケージの名前と版を返す（入れ替えるとキャッシュを作り直す）", () => {
  const pkgFile = path.join(PLUGIN_ROOT, "node_modules", "@ast-grep", "cli", "package.json");
  const { version } = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as { version: string };
  assert.equal(astGrepIdentity(), `@ast-grep/cli@${version}`);
});

test("有効なルールがあるのに ast-grep の設定がないパックは、errors で知らせる", () => {
  const { root, paths, compiled } = setupProject();
  write(root, "src/repo.ts", SQL_VIOLATION);
  const withoutCore = { ...compiled, astGrep: compiled.astGrep.filter((r) => r.pack !== "security-resilience") };
  const result = check(paths, withoutCore, { paths: ["src/repo.ts"] });
  assert.ok(result.errors.some((e) => e.includes("security-resilience")), result.errors.join("\n"));
  assert.deepEqual(result.packsFailed, ["security-resilience"]);
});

test("キャッシュの中の名前がフォルダとファイルで入れ替わっていても（持ち込まれた・壊れた）、作り直して検査できる", () => {
  const swaps: { name: string; swap: (paths: ProjectPaths, legit: Compiled) => void }[] = [
    { name: ".torus/cache がファイル", swap: (paths) => replaceWithFile(paths.cacheDir) },
    { name: "sg-<…> がファイル", swap: (_paths, legit) => replaceWithFile(legit.astGrepDir) },
    { name: "compiled.json.sig がフォルダ", swap: (paths) => replaceWithDir(path.join(paths.cacheDir, "compiled.json.sig")) },
    {
      name: "setup.json がフォルダ（compiled.json も書き換えて作り直させる）",
      swap: (paths, legit) => {
        replaceWithDir(path.join(legit.astGrepDir, "setup.json"));
        fs.writeFileSync(path.join(paths.cacheDir, "compiled.json"), "{}");
      },
    },
  ];
  for (const { name, swap } of swaps) {
    const { root, paths } = setupProject();
    write(root, "src/repo.ts", SQL_VIOLATION);
    swap(paths, loadCompiled(paths));
    const result = check(paths, loadCompiled(paths), { paths: ["src/repo.ts"] });
    assert.ok(result.findings.some((f) => f.principle === "SEC-INJ-002"), name);
  }
});
