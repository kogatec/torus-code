import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "../git.ts";
import { t } from "../i18n.ts";
import type { Language, ProjectPaths } from "../paths.ts";
import { ATTACK_LIMITS, ATTACK_TEST_DIR } from "./limits.ts";
import { lintAttackSource } from "./lint.ts";
import { classify, parseResults, type ReportKind, type TestResult } from "./judge.ts";
import type { AttackEntry, InconclusiveReason, RunOutcome } from "./types.ts";

export { classify, parseResults, type TestResult };

export interface AttackRun {
  outcome: RunOutcome;
  reason: InconclusiveReason | null;
  ms: number;
  results: TestResult[];
  /** 標準出力・標準エラーの抜粋（64KB まで） */
  output: string;
}

interface RunnerSpec {
  kind: ReportKind;
  /** 実行ファイル（シェルを通さない）。見つからなければ no-runner */
  file(): string;
  /** permission モデルで隔離できる言語か（node だけ。python はプロジェクトの外に書かせない手段がない） */
  permission: boolean;
  args(ctx: { testFile: string; root: string; tmp: string; report: string; permission: boolean }): string[];
}

const MAX_LOG_BYTES = 64 * 1024;
const MAX_PARSE_BYTES = 1024 * 1024;
const MS_PER_SEC = 1000;
const NODE_FLAGS = process.allowedNodeEnvironmentFlags;

/**
 * node で試験ファイルをそのまま実行する（--test は使わない：試験ランナーは子プロセスと glob のために権限が要り、permission と両立しない。
 * node v26 で確認）。使える版では permission モデルで、読むのはプロジェクトと一時フォルダだけ、書くのは一時フォルダだけにする（子プロセスは許可しない）。
 * TAP は標準出力ではなく一時フォルダのファイルへ出す（試験の console.log で結果を偽装できないように）
 */
function nodeArgs({ testFile, root, tmp, report, permission }: { testFile: string; root: string; tmp: string; report: string; permission: boolean }): string[] {
  const flags = permission ? ["--permission", `--allow-fs-read=${root}`, `--allow-fs-read=${tmp}`, `--allow-fs-write=${tmp}`] : [];
  return [...flags, "--test-reporter=tap", `--test-reporter-destination=${report}`, testFile];
}

const NODE_RUNNER: RunnerSpec = { kind: "tap", permission: true, file: () => process.execPath, args: nodeArgs };

/** 実行してよい実行ファイルの許可リスト。rust・go・java は v1 では未対応（null） */
export const RUNNERS: Record<Language, RunnerSpec | null> = {
  typescript: NODE_RUNNER,
  javascript: NODE_RUNNER,
  python: {
    kind: "junit",
    permission: false,
    file: () => "python3",
    // プロジェクトの ini・conftest・addopts に左右されないようにする
    args: ({ testFile, report }) => {
      const dir = path.dirname(testFile);
      return ["-I", "-B", "-m", "pytest", "-c", "/dev/null", "-o", "addopts=", `--rootdir=${dir}`, `--confcutdir=${dir}`, "-p", "no:cacheprovider", "-q", "--tb=short", `--junitxml=${report}`, "--", testFile];
    },
  },
  rust: null,
  go: null,
  java: null,
};

const PROD_VARS = ["NODE_ENV", "APP_ENV", "ENV", "RAILS_ENV", "FLASK_ENV", "TORUS_ENV"];
const PROD_VALUES = new Set(["production", "prod"]);
const PASS_THROUGH = ["PATH", "LANG", "LC_ALL", "TZ"];
const DEAD_PROXY = "http://127.0.0.1:9";

/** 実行を拒む環境か。"prod"（本番らしい）、"nested"（試験の中からの入れ子）、なければ null */
export function checkRunEnvironment(env: NodeJS.ProcessEnv): "prod" | "nested" | null {
  if (env.TORUS_ATTACK === "1") return "nested";
  const prod = PROD_VARS.some((name) => PROD_VALUES.has((env[name] ?? "").trim().toLowerCase()));
  return prod ? "prod" : null;
}

/** 試験に渡す環境変数。許可リスト方式で新しく作る（親の秘密・接続先・トークンは渡らない）。.env は読まない */
export function buildEnv(parent: NodeJS.ProcessEnv, tmp: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of PASS_THROUGH) if (parent[name] !== undefined) env[name] = parent[name];
  return {
    ...env,
    TMPDIR: tmp,
    HOME: tmp,
    DOTENV_CONFIG_PATH: path.join(tmp, "no-such.env"),
    NODE_ENV: "test",
    TORUS_ATTACK: "1",
    CI: "1",
    HTTP_PROXY: DEAD_PROXY,
    HTTPS_PROXY: DEAD_PROXY,
    ALL_PROXY: DEAD_PROXY,
    NO_PROXY: "127.0.0.1,localhost",
  };
}

/** 登録簿の testFile を、置き場所の内側の本物のファイルへ解決する。ルート・置き場所・ファイルをすべて realpath にそろえて比べる。外側・シンボリックリンク・名前の違反は例外 */
export function safeTestPath(root: string, testFile: string): string {
  const refuse = (): never => {
    throw new Error(t("attack.err.testPath", { file: testFile }));
  };
  try {
    const realRoot = fs.realpathSync(root);
    const realDir = fs.realpathSync(path.resolve(realRoot, ATTACK_TEST_DIR));
    const abs = path.resolve(realRoot, testFile);
    if (fs.lstatSync(abs).isSymbolicLink()) return refuse();
    const real = fs.realpathSync(abs);
    return path.dirname(real) === realDir ? real : refuse();
  } catch {
    return refuse();
  }
}

/** 置き場所の中のすべてのファイル（登録したもの以外の補助ファイルも）の相対パス。シンボリックリンクは拒否の対象 */
function filesInTestDir(root: string): string[] {
  const dir = path.join(fs.realpathSync(root), ATTACK_TEST_DIR);
  const found: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else found.push(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return found;
}

/** 実行前の検査：置き場所と静的検査（lint）。実行する1本だけでなく、置き場所の中のすべてのファイルを検査する。問題の説明を返す（なければ null） */
export function refusalFor(paths: ProjectPaths, entry: AttackEntry): string | null {
  try {
    safeTestPath(paths.root, entry.testFile);
    for (const file of filesInTestDir(paths.root)) {
      if (fs.lstatSync(file).isSymbolicLink()) return t("attack.err.testPath", { file: path.basename(file) });
      const issues = lintAttackSource(fs.readFileSync(file, "utf8"));
      if (issues.length) return issues.map((i) => `${path.basename(file)}: ${i.message}`).join("\n");
    }
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

/** git の作業ツリーの状態の指紋（変更されたファイルの中身まで含める）。.torus/attacks と .torus/cache は除く。git でなければ null */
function treeFingerprint(root: string): string | null {
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  const status = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (top.status !== 0 || status.status !== 0) return null;
  const hash = crypto.createHash("sha256");
  const tokens = status.stdout.split("\0").filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const rel = tokens[i].slice(3);
    if (tokens[i][0] === "R" || tokens[i][0] === "C") i += 1;
    const relToRoot = path.relative(root, path.join(top.stdout.trim(), rel)).split(path.sep).join("/");
    if (relToRoot.startsWith(".torus/attacks/") || relToRoot.startsWith(".torus/cache/")) continue;
    let body = "gone";
    try {
      body = crypto.createHash("sha256").update(fs.readFileSync(path.join(root, relToRoot))).digest("hex");
    } catch {
      // 消えたファイルも状態の一部
    }
    hash.update(`${tokens[i]}\0${body}\0`);
  }
  return hash.digest("hex");
}

interface Finished {
  exitCode: number | null;
  timedOut: boolean;
  spawnFailed: boolean;
  output: string;
}

/** shell を使わず、プロセスグループごと管理して実行する。時間切れはグループごと SIGKILL */
function execute(file: string, args: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }): Promise<Finished> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    let spawnFailed = false;
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // すでに終わっている
      }
    };
    const collect = (chunk: Buffer) => {
      if (output.length < MAX_PARSE_BYTES) output += chunk.toString("utf8");
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    child.on("error", () => {
      spawnFailed = true;
      clearTimeout(timer);
      resolve({ exitCode: null, timedOut, spawnFailed, output });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      killGroup();
      resolve({ exitCode: code, timedOut, spawnFailed, output });
    });
  });
}

/** 制限時間。TORUS_ATTACK_TIMEOUT_MS（または opts）で短くできるが、1本の上限は超えない */
export function timeoutMsFrom(env: NodeJS.ProcessEnv, override: number | undefined): number {
  const limit = ATTACK_LIMITS.perTestTimeoutSec * MS_PER_SEC;
  const requested = override ?? Number(env.TORUS_ATTACK_TIMEOUT_MS);
  return Number.isFinite(requested) && requested > 0 ? Math.min(requested, limit) : limit;
}

function readIfExists(file: string): string {
  try {
    return fs.readFileSync(file, "utf8").slice(0, MAX_PARSE_BYTES);
  } catch {
    return "";
  }
}

export interface RunOptions {
  /** 親の環境変数（既定は process.env）。許可リストに通した値だけが試験に渡る */
  env?: NodeJS.ProcessEnv;
  /** 制限時間（ミリ秒）。TORUS_ATTACK_TIMEOUT_MS より優先 */
  timeoutMs?: number;
  /** false なら permission モデルを使わない（tampered の検査そのものを試すとき用。既定は true） */
  sandbox?: boolean;
}

function inconclusiveRun(reason: InconclusiveReason, started: number, output = ""): AttackRun {
  return { outcome: "inconclusive", reason, ms: Date.now() - started, results: [], output };
}

function sha256Of(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** この環境で隔離して実行できるか。node は permission モデルが要る。python は隔離する手段がないので、TORUS_ATTACK_ALLOW_UNSANDBOXED=1 のときだけ */
function sandboxPlan(spec: RunnerSpec, parent: NodeJS.ProcessEnv, opts: RunOptions): { permission: boolean; allowed: boolean } {
  if (!spec.permission) return { permission: false, allowed: parent.TORUS_ATTACK_ALLOW_UNSANDBOXED === "1" };
  const permission = NODE_FLAGS.has("--permission") && opts.sandbox !== false;
  return { permission, allowed: permission || opts.sandbox === false };
}

/** permission 下では、レポートのファイルを閉じるときの fsync が拒否されて終了コードが 1 になる（node v26 で確認）。その既知の雑音だけは 0 とみなす */
function effectiveExitCode(done: Finished, permission: boolean): number | null {
  const noise = permission && done.exitCode === 1 && /fsync API is disabled when Permission Model/.test(done.output);
  return noise ? 0 : done.exitCode;
}

/** 攻撃テスト1件を実行して判定する。置き場所と静的検査に通らなければ例外（呼び出し側が先に refusalFor で確かめる） */
export async function runAttack(entry: AttackEntry, paths: ProjectPaths, opts: RunOptions = {}): Promise<AttackRun> {
  const started = Date.now();
  const spec = RUNNERS[entry.language];
  if (!spec) return inconclusiveRun("runner-unsupported", started);
  const refusal = refusalFor(paths, entry);
  if (refusal) throw new Error(refusal);
  const parent = opts.env ?? process.env;
  const root = fs.realpathSync(paths.root);
  const testFile = safeTestPath(root, entry.testFile);
  if (entry.testSha256 && entry.testSha256 !== sha256Of(testFile)) return inconclusiveRun("test-modified", started);
  const plan = sandboxPlan(spec, parent, opts);
  if (!plan.allowed) return inconclusiveRun("no-sandbox", started);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "torus-attack-")));
  try {
    // 作業ディレクトリは新しい一時ディレクトリ（プロジェクトの .env などを既定の探し方で拾わせない）
    const cwd = path.join(tmp, "cwd");
    fs.mkdirSync(cwd);
    const report = path.join(tmp, spec.kind === "tap" ? "report.tap" : "report.xml");
    const before = treeFingerprint(root);
    const done = await execute(spec.file(), spec.args({ testFile, root, tmp, report, permission: plan.permission }), {
      cwd,
      env: buildEnv(parent, tmp),
      timeoutMs: timeoutMsFrom(parent, opts.timeoutMs),
    });
    const output = done.output.slice(0, MAX_LOG_BYTES);
    if (done.spawnFailed) return inconclusiveRun("no-runner", started, output);
    if (done.timedOut) return inconclusiveRun("timeout", started, output);
    if (entry.language === "python" && /No module named pytest/.test(done.output)) return inconclusiveRun("no-runner", started, output);
    if (before !== null && before !== treeFingerprint(root)) return inconclusiveRun("tampered", started, output);
    const parsed = parseResults(spec.kind, readIfExists(report), path.basename(testFile));
    const verdict = classify(parsed, spec.kind, effectiveExitCode(done, plan.permission));
    return { ...verdict, ms: Date.now() - started, results: parsed.results, output };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
