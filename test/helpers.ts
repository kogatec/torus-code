import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { digestFolder, loadCacheKey, writeSignedFile } from "../src/core/cache.ts";
import { PLUGIN_ROOT, projectPaths, type ProjectPaths } from "../src/core/paths.ts";
import { initProject, type StyleChoice } from "../src/core/project.ts";
import type { Compiled } from "../src/core/resolve.ts";

export const CLI = path.join(PLUGIN_ROOT, "src", "cli.ts");
export const BIN = path.join(PLUGIN_ROOT, "bin", "torus");

const created: string[] = [];
process.on("exit", () => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

export function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torus-"));
  created.push(dir);
  return dir;
}

export interface TestProject {
  root: string;
  paths: ProjectPaths;
  compiled: Compiled;
}

/** 既定は セキュリティ（主）＋ 保守性（副） */
export function setupProject(choice: Partial<StyleChoice> = {}): TestProject {
  const root = tmpDir();
  const paths = projectPaths(root);
  const compiled = initProject(paths, {
    primary: "security-resilience",
    secondary: [{ pack: "maintainable", weight: 0.5 }],
    ...choice,
  });
  return { root, paths, compiled };
}

/**
 * コンパイル済みのルールを1本ずつ壊して、ast-grep が設定を読めない（検査そのものが失敗する）状態を作る。
 * onlyPack を渡せばそのパックだけ、渡さなければすべてのパックの設定を壊す。
 * キャッシュは印とハッシュで守られていて、書き換えると作り直されてしまうので、壊したあと、そのキャッシュを使う
 * プロセスの鍵（home の鍵。フックの子プロセスは hookHome）で付け直す
 */
export function breakCompiledRule(paths: ProjectPaths, opts: { onlyPack?: string; home?: string } = {}): void {
  const file = path.join(paths.cacheDir, "compiled.json");
  const compiled = JSON.parse(fs.readFileSync(file, "utf8")) as Compiled;
  for (const run of compiled.astGrep.filter((r) => opts.onlyPack === undefined || r.pack === opts.onlyPack)) {
    const ruleDir = path.join(path.dirname(run.sgconfig), "rules", "TypeScript");
    const [rule] = fs.readdirSync(ruleDir);
    fs.writeFileSync(path.join(ruleDir, rule), 'id: broken\nlanguage: TypeScript\nrule: { regex: "(" }\n');
  }
  const resigned = { ...compiled, astGrepDigest: digestFolder(path.join(compiled.astGrepDir, "packs")) };
  writeSignedFile(file, JSON.stringify(resigned, null, 2), loadCacheKey(opts.home ?? os.homedir()));
}

/**
 * 副スタイル（保守性）のパックにルールを足す。refer なら MNT-TEST-003 の静的検査から参照して有効にする
 * （中身を変えたパックは lock.json と食い違うが、compile はそのまま読む）
 */
export function addSecondaryRule(
  root: string,
  fields: { id: string; language: string } & Record<string, unknown>,
  opts: { refer?: boolean } = {},
): void {
  const packDir = path.join(root, ".torus", "packs", "maintainable");
  const rule = { severity: "hint", message: "x", metadata: { principle: "MNT-TEST-003" }, rule: { pattern: "NEVER_MATCHES()" }, ...fields };
  fs.appendFileSync(path.join(packDir, "rules", "ZZ-added.yml"), `---\n${YAML.stringify(rule)}`);
  if (!opts.refer) return;
  const file = path.join(packDir, "principles", "MNT-TEST-003.yaml");
  const principle = YAML.parse(fs.readFileSync(file, "utf8"));
  principle.checks.static = [...(principle.checks.static ?? []), fields.id];
  fs.writeFileSync(file, YAML.stringify(principle));
}

/** p を同じ名前のファイルに置き換える（キャッシュの中の名前の種類を入れ替える攻撃・壊れ） */
export function replaceWithFile(p: string): void {
  fs.rmSync(p, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "x\n");
}

/** p を同じ名前のフォルダに置き換える */
export function replaceWithDir(p: string): void {
  fs.rmSync(p, { recursive: true, force: true });
  fs.mkdirSync(p, { recursive: true });
}

export function write(root: string, rel: string, content: string): string {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/** SQL をテンプレート文字列で組み立てる（SEC-INJ-002 に違反する） */
export const SQL_VIOLATION =
  "export function find(db: Db, id: string) {\n  return db.query(`SELECT * FROM users WHERE id = ${id}`);\n}\n";
export const CLEAN_CODE = "/** 足す */\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n";

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** 子プロセスのホーム。初回設定の記録（~/.torus-code）が、本物のホームに書かれないようにする */
const TEST_HOME = tmpDir();
// 同じプロセスで動く compile も、キャッシュの鍵（~/.torus-code/cache-key）を本物のホームに書かないようにする
process.env.HOME = TEST_HOME;

/** src/cli.ts を子プロセスで実行し、終わるのを待つ（同時にいくつも動かすとき） */
export function runCliAsync(args: string[], opts: { cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd, env: { ...process.env, HOME: TEST_HOME } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/** src/cli.ts を子プロセスで実行する */
export function runCli(args: string[], opts: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {}): RunResult {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd,
    input: opts.input ?? "",
    encoding: "utf8",
    env: { ...process.env, HOME: TEST_HOME, ...opts.env },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** プロジェクトごとのホーム。セッションの記録（~/.torus-code/sessions）が、同じセッション ID を使うテストどうしで混ざらないようにする */
const homes = new Map<string, string>();
/** runHookProc がそのプロジェクトのフックに使うホーム（キャッシュの鍵もここにある） */
export function hookHome(projectDir: string): string {
  return homeFor(projectDir);
}

function homeFor(projectDir: string): string {
  let home = homes.get(projectDir);
  if (!home) {
    home = tmpDir();
    homes.set(projectDir, home);
  }
  return home;
}

/** Claude Code と同じく、標準入力に JSON を渡してフックを実行する（セッションを projectDir で始めた形。env.HOME で共有もできる） */
export function runHookProc(event: string, input: unknown, projectDir: string, env: NodeJS.ProcessEnv = {}): RunResult {
  return runCli(["hook", event], {
    input: JSON.stringify(input),
    env: { CLAUDE_PROJECT_DIR: projectDir, HOME: homeFor(projectDir), ...env },
    cwd: projectDir,
  });
}

/** フックが止めた（decision: block）か */
export function isBlock(r: RunResult): boolean {
  return r.stdout.trim() !== "" && (JSON.parse(r.stdout) as { decision?: unknown }).decision === "block";
}

/** Claude Code と同じ順序（pre → 書き込み → post）で Write を再現する */
export function writeWithHooks(root: string, session: string, rel: string, content: string): { pre: RunResult; post: RunResult } {
  const file = path.join(root, rel);
  const input = { session_id: session, cwd: root, tool_name: "Write", tool_input: { file_path: file, content } };
  const pre = runHookProc("pre-tool-use", { ...input, hook_event_name: "PreToolUse" }, root);
  write(root, rel, content);
  const post = runHookProc("post-tool-use", { ...input, hook_event_name: "PostToolUse" }, root);
  return { pre, post };
}

export function git(cwd: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} に失敗: ${r.stderr}`);
  return r.stdout;
}
