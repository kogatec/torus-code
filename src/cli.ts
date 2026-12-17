import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { check, type CheckResult, type Finding } from "./core/checker.ts";
import { exportAgentsMd, exportCursorRules, exportGitHook } from "./core/exporters.ts";
import { git } from "./core/git.ts";
import { resolveLanguage, t, withLanguage, type Lang } from "./core/i18n.ts";
import { displayNotice } from "./core/notices.ts";
import { findingMessage, packName, principleSummary } from "./core/pack-text.ts";
import { listPacks } from "./core/packs.ts";
import {
  BUNDLED_PACKS_DIR,
  findProjectRoot,
  languageOf,
  projectPaths,
  relativeToRoot,
  type ProjectPaths,
} from "./core/paths.ts";
import type { Phase } from "./core/profile.ts";
import {
  applyUpdate,
  checkLock,
  initProject,
  planUpdate,
  relock,
  setStyle,
  type StyleChoice,
} from "./core/project.ts";
import {
  findPrincipleForExplain,
  guessLayers,
  levelLabel,
  renderCheckReport,
  renderExplain,
  renderStyles,
  reviewPointsFor,
} from "./core/render.ts";
import { loadCompiled, type Compiled } from "./core/resolve.ts";
import { listFileStates } from "./core/session.ts";
import { runHook } from "./hooks.ts";
import { runMcpServer } from "./mcp.ts";

const usage = () => t("cli.usage");

type Values = Record<string, any>;

// head などに繋いで途中で閉じられても、エラーを出さずに終わる
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
  throw err;
});

const COMMON_OPTIONS = {
  project: { type: "string" },
  "torus-dir": { type: "string" },
} as const;

function parse(args: string[], options: Record<string, { type: "string" | "boolean"; multiple?: boolean }> = {}) {
  try {
    const { values, positionals } = parseArgs({
      args,
      options: { ...COMMON_OPTIONS, ...options },
      allowPositionals: true,
      strict: true,
    });
    return { values: values as Values, positionals };
  } catch (err) {
    throw new Error(t("cli.err.options", { message: (err as Error).message }));
  }
}

function out(text = ""): void {
  process.stdout.write(text + "\n");
}

function startDir(values: Values): string {
  return path.resolve(values.project ?? process.cwd());
}

/** 設定済みのプロジェクトの paths。見つからなければエラー */
function configuredPaths(values: Values): ProjectPaths {
  const start = startDir(values);
  if (values["torus-dir"]) {
    const paths = projectPaths(start, path.resolve(values["torus-dir"]));
    if (!fs.existsSync(paths.profile)) throw new Error(t("cli.err.notConfigured"));
    return paths;
  }
  const root = findProjectRoot(start);
  if (!root) throw new Error(t("cli.err.notConfigured"));
  return projectPaths(root);
}

function parseSecondary(items: string[]): { pack: string; weight: number }[] {
  return items.map((item) => {
    const [pack, w] = item.split(":");
    const weight = w === undefined ? 0.5 : Number(w);
    if (!pack || !(weight > 0 && weight < 1)) {
      throw new Error(t("cli.err.secondary", { item }));
    }
    return { pack, weight };
  });
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new Error(t("cli.err.oneOf", { name, allowed: allowed.join(" / "), value }));
  return value as T;
}

const PHASES = ["production", "prototype"] as const;
const REVIEWS = ["auto", "off", "always"] as const;
const phaseLabel = (phase: Phase): string => t(`label.phase.${phase}`);

function describeSetup(compiled: Compiled): string[] {
  const primary = compiled.packs.find((p) => p.role === "primary");
  const secondary = compiled.packs.filter((p) => p.role === "secondary");
  const mandatory = compiled.principles.filter((p) => p.level === "mandatory").length;
  return [
    t("cli.setup.primary", { name: primary ? packName(primary.id, primary.name) : "", id: primary?.id ?? "" }),
    t("cli.setup.secondary", {
      list: secondary.length
        ? secondary.map((p) => t("cli.setup.secondaryItem", { name: packName(p.id, p.name), id: p.id, weight: p.weight })).join(t("list.sep"))
        : t("cli.setup.none"),
    }),
    t("cli.setup.phase", { phase: phaseLabel(compiled.profile.phase), review: compiled.profile.review }),
    t("cli.setup.principles", { count: compiled.principles.length, mandatory, rules: compiled.rules.length }),
  ];
}

async function ask(rl: readline.Interface, question: string): Promise<string> {
  return (await rl.question(question)).trim();
}

async function promptChoice(): Promise<StyleChoice> {
  const packs = listPacks(BUNDLED_PACKS_DIR);
  out(renderStyles(packs));
  out();
  out(t("cli.prompt.styles"));
  packs.forEach((p, i) => out(t("cli.prompt.styleItem", { n: i + 1, name: packName(p.id, p.name), id: p.id })));
  out();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const pick = (answer: string): string => {
      const byNumber = packs[Number(answer) - 1];
      const found = byNumber ?? packs.find((p) => p.id === answer);
      if (!found) throw new Error(t("cli.err.noSuchStyle", { answer }));
      return found.id;
    };
    const primary = pick(await ask(rl, t("cli.prompt.primary")));
    const secondaryAnswer = await ask(rl, t("cli.prompt.secondary"));
    const secondary = secondaryAnswer
      ? secondaryAnswer.split(",").map((s) => ({ pack: pick(s.trim()), weight: 0.5 }))
      : [];
    const phaseAnswer = await ask(rl, t("cli.prompt.phase"));
    const phase: Phase = phaseAnswer === "2" || phaseAnswer === "prototype" ? "prototype" : "production";
    return { primary, secondary, phase };
  } finally {
    rl.close();
  }
}

async function cmdInit(args: string[]): Promise<number> {
  const { values } = parse(args, {
    primary: { type: "string" },
    secondary: { type: "string", multiple: true },
    phase: { type: "string" },
    review: { type: "string" },
    force: { type: "boolean" },
  });
  const root = startDir(values);
  const paths = projectPaths(root, values["torus-dir"] ? path.resolve(values["torus-dir"]) : undefined);
  let choice: StyleChoice;
  if (values.primary) {
    choice = {
      primary: values.primary,
      secondary: parseSecondary(values.secondary ?? []),
      phase: oneOf(values.phase, PHASES, "--phase"),
      review: oneOf(values.review, REVIEWS, "--review"),
    };
  } else if (process.stdin.isTTY) {
    choice = await promptChoice();
    choice.review = oneOf(values.review, REVIEWS, "--review");
  } else {
    process.stderr.write(t("cli.errorPrefix", { message: t("cli.err.needPrimary") }) + "\n\n" + usage());
    return 2;
  }
  const compiled = initProject(paths, choice, { force: values.force === true });
  out(t("cli.init.done"));
  for (const line of describeSetup(compiled)) out(line);
  out(t("cli.init.files"));
  const shown = (f: string) => relativeToRoot(paths.root, f) ?? f;
  for (const f of [paths.profile, paths.lock, paths.decisions, path.join(paths.torusDir, ".gitignore")]) out(`  ${shown(f)}`);
  for (const p of compiled.packs) out(`  ${shown(path.join(paths.packsDir, p.id))}/`);
  return 0;
}

function cmdStyles(args: string[]): number {
  const { values } = parse(args, { json: { type: "boolean" } });
  const packs = listPacks(BUNDLED_PACKS_DIR);
  if (values.json) {
    out(
      JSON.stringify(
        packs.map((p) => ({
          id: p.id,
          version: p.version,
          name: p.name,
          description: p.description,
          values: p.values,
          suited_for: p.suited_for,
          tradeoffs: p.tradeoffs,
          principles: p.principles.length,
          mandatory: p.principles.filter((x) => x.level === "mandatory").length,
          verification: p.verification ?? {},
        })),
        null,
        2,
      ),
    );
  } else {
    out(renderStyles(packs));
  }
  return 0;
}

function cmdStyle(args: string[]): number {
  const { values, positionals } = parse(args, {
    primary: { type: "string" },
    secondary: { type: "string", multiple: true },
    phase: { type: "string" },
    review: { type: "string" },
  });
  const paths = configuredPaths(values);
  const sub = positionals[0];
  if (sub === undefined) {
    for (const line of describeSetup(loadCompiled(paths))) out(line);
    return 0;
  }
  if (sub !== "set") throw new Error(t("cli.err.styleSub", { sub }));
  const change: Partial<StyleChoice> = {};
  if (values.primary) change.primary = values.primary;
  if (values.secondary) {
    const items: string[] = values.secondary;
    change.secondary = items.length === 1 && items[0] === "none" ? [] : parseSecondary(items);
  }
  change.phase = oneOf(values.phase, PHASES, "--phase");
  change.review = oneOf(values.review, REVIEWS, "--review");
  if (!change.primary && !change.secondary && !change.phase && !change.review) {
    throw new Error(t("cli.err.styleNothing"));
  }
  const compiled = setStyle(paths, change);
  out(t("cli.style.done"));
  for (const line of describeSetup(compiled)) out(line);
  return 0;
}

function cmdStatus(args: string[]): number {
  const { values } = parse(args);
  const paths = configuredPaths(values);
  const compiled = loadCompiled(paths);
  out(t("cli.status.project", { path: paths.root }));
  out(t("cli.status.config", { path: paths.profile }));
  for (const line of describeSetup(compiled)) out(line);
  out(t("cli.status.packs"));
  for (const p of compiled.packs) {
    out(
      t("cli.status.packItem", {
        id: p.id,
        version: p.version,
        hash: p.hash,
        role: p.role === "primary" ? t("cli.status.rolePrimary") : t("cli.status.roleSecondary", { weight: p.weight }),
      }),
    );
  }
  const lock = checkLock(paths);
  out(lock.ok ? t("cli.status.lockOk") : t("cli.status.lockProblems"));
  for (const problem of lock.problems) out(`  - ${displayNotice(problem)}`);
  if (compiled.warnings.length) {
    out(t("cli.status.warnings"));
    for (const w of compiled.warnings) out(`  - ${displayNotice(w)}`);
  }
  if (compiled.skipped.length) {
    out(t("cli.status.skipped"));
    for (const s of compiled.skipped) out(t("cli.status.skippedItem", { id: s.id, reason: displayNotice(s.reason) }));
  }
  return 0;
}

function cmdPrinciples(args: string[]): number {
  const { values } = parse(args, { json: { type: "boolean" } });
  const compiled = loadCompiled(configuredPaths(values));
  if (values.json) {
    out(
      JSON.stringify(
        compiled.principles.map((p) => ({
          id: p.id,
          level: p.level,
          summary: p.summary,
          title: p.title,
          pack: p.pack,
          rank: p.rank,
        })),
        null,
        2,
      ),
    );
  } else {
    for (const p of compiled.principles) out(`[${p.id}] ${levelLabel(p.level)} ${principleSummary(p)}`);
  }
  return 0;
}

function cmdExplain(args: string[]): number {
  const { values, positionals } = parse(args);
  const id = positionals[0];
  if (!id) throw new Error(t("cli.err.needId"));
  let paths: ProjectPaths | null = null;
  try {
    paths = configuredPaths(values);
  } catch {
    // 未設定でも、同梱パックから探せる
  }
  const found = findPrincipleForExplain(paths, paths ? loadCompiled(paths) : null, id);
  if (!found) throw new Error(t("cli.err.noPrinciple", { id }));
  out(renderExplain(found));
  return 0;
}

function failsOn(result: CheckResult, failOn: string): boolean {
  const any = (pred: (f: Finding) => boolean) => result.findings.some(pred);
  switch (failOn) {
    case "never":
      return false;
    case "error":
      return any((f) => f.blocking || f.severity === "error");
    case "warning":
      return any((f) => f.blocking || f.severity === "error" || f.severity === "warning");
    default:
      return any((f) => f.blocking);
  }
}

function cmdCheck(args: string[]): number {
  const { values, positionals } = parse(args, {
    diff: { type: "string" },
    changed: { type: "boolean" },
    json: { type: "boolean" },
    "fail-on": { type: "string" },
  });
  const failOn = oneOf(values["fail-on"], ["blocking", "error", "warning", "never"] as const, "--fail-on") ?? "blocking";
  const paths = configuredPaths(values);
  const compiled = loadCompiled(paths);
  const result = check(paths, compiled, {
    paths: positionals.map((p) => path.resolve(p)),
    diffBase: values.diff ?? (values.changed ? "HEAD" : undefined),
  });
  out(values.json ? JSON.stringify(result, null, 2) : renderCheckReport(result));
  return failsOn(result, failOn) ? 1 : 0;
}

interface AuditRecord {
  ts: string;
  total: number;
  byPrinciple: Record<string, number>;
}

function readLastAudit(file: string): AuditRecord | null {
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]) as AuditRecord;
    } catch {
      // 壊れた行は飛ばして、その前を見る
    }
  }
  return null;
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

function cmdAudit(args: string[]): number {
  const { values } = parse(args, { json: { type: "boolean" } });
  const paths = configuredPaths(values);
  const result = check(paths, loadCompiled(paths));
  const previous = readLastAudit(paths.auditHistory);

  const byPrinciple: Record<string, number> = {};
  const bySeverity: Record<string, Record<string, number>> = {};
  for (const f of result.findings) {
    byPrinciple[f.principle] = (byPrinciple[f.principle] ?? 0) + 1;
    const sev = (bySeverity[f.principle] ??= {});
    sev[f.severity] = (sev[f.severity] ?? 0) + 1;
  }
  const record: AuditRecord = { ts: new Date().toISOString(), total: result.findings.length, byPrinciple };
  fs.mkdirSync(path.dirname(paths.auditHistory), { recursive: true });
  fs.appendFileSync(paths.auditHistory, JSON.stringify(record) + "\n");

  const waived = result.waived.map((w) => ({
    file: w.finding.file,
    line: w.finding.line,
    principle: w.finding.principle,
    reason: w.reason,
  }));
  const invalid = result.invalidAllows.map((f) => ({ file: f.file, line: f.line, principle: f.principle }));
  if (values.json) {
    out(
      JSON.stringify(
        {
          ts: record.ts,
          filesScanned: result.filesScanned,
          total: record.total,
          byPrinciple: Object.fromEntries(
            Object.entries(byPrinciple).map(([id, total]) => [id, { total, ...bySeverity[id] }]),
          ),
          waived,
          invalidAllows: invalid,
          previous: previous ? { ts: previous.ts, total: previous.total } : null,
          delta: previous ? record.total - previous.total : null,
          errors: result.errors,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  out(t("cli.audit.title", { files: result.filesScanned }));
  out(t("cli.audit.summary", { total: record.total, blocking: result.findings.filter((f) => f.blocking).length }));
  out();
  out(t("cli.audit.byPrinciple"));
  const ids = Object.keys(byPrinciple).sort((a, b) => byPrinciple[b] - byPrinciple[a] || a.localeCompare(b));
  if (ids.length === 0) out(t("cli.audit.none"));
  for (const id of ids) {
    const sev = ["error", "warning", "info", "hint"]
      .filter((s) => bySeverity[id][s])
      .map((s) => `${s} ${bySeverity[id][s]}`)
      .join(" / ");
    out(t("cli.audit.principleLine", { id, count: byPrinciple[id], severities: sev }));
  }
  out();
  out(t("cli.audit.waived", { count: waived.length }));
  for (const w of waived) out(`- ${w.file}:${w.line} [${w.principle}] ${w.reason}`);
  if (invalid.length) {
    out();
    out(t("cli.audit.invalid", { count: invalid.length }));
    for (const w of invalid) out(`- ${w.file}:${w.line} [${w.principle}]`);
  }
  out();
  if (previous) {
    out(t("cli.audit.deltaTitle", { ts: previous.ts }));
    out(t("cli.audit.deltaTotal", { from: previous.total, to: record.total, delta: signed(record.total - previous.total) }));
    const all = new Set([...Object.keys(previous.byPrinciple), ...ids]);
    for (const id of [...all].sort()) {
      const d = (byPrinciple[id] ?? 0) - (previous.byPrinciple[id] ?? 0);
      if (d !== 0) out(`- [${id}] ${signed(d)}`);
    }
  } else {
    out(t("cli.audit.noPrevious"));
  }
  for (const e of result.errors) out(t("label.note", { text: displayNotice(e) }));
  return 0;
}

function cmdUpdate(args: string[]): number {
  const { values } = parse(args, { yes: { type: "boolean" } });
  const paths = configuredPaths(values);
  const plans = planUpdate(paths);
  if (plans.length === 0) {
    out(t("cli.update.none"));
    return 0;
  }
  for (const plan of plans) {
    out(t("cli.update.pack", { pack: plan.pack, from: plan.from, to: plan.to }));
    out(t("cli.update.added", { list: plan.diff.added.join(", ") || t("label.none") }));
    out(t("cli.update.removed", { list: plan.diff.removed.join(", ") || t("label.none") }));
    out(t("cli.update.changed", { list: plan.diff.changed.join(", ") || t("label.none") }));
    out(t("cli.update.rules", { value: t(plan.diff.rulesChanged ? "label.yes" : "label.none") }));
  }
  if (values.yes) {
    applyUpdate(paths, plans.map((p) => p.pack));
    out(t("cli.update.done"));
  } else {
    out(t("cli.update.hint"));
  }
  return 0;
}

function cmdLock(args: string[]): number {
  const { values } = parse(args);
  relock(configuredPaths(values));
  out(t("cli.lock.done"));
  return 0;
}

function cmdExport(args: string[]): number {
  const { values, positionals } = parse(args);
  const target = positionals[0];
  if (!["agents-md", "cursor", "git-hook"].includes(target ?? "")) {
    throw new Error(t("cli.err.exportTarget"));
  }
  const paths = configuredPaths(values);
  let file: string;
  if (target === "git-hook") file = exportGitHook(paths);
  else if (target === "cursor") file = exportCursorRules(paths, loadCompiled(paths));
  else file = exportAgentsMd(paths, loadCompiled(paths));
  out(t("cli.export.done", { file }));
  return 0;
}

function gitLines(root: string, args: string[]): string[] {
  const r = git(root, args);
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

function latestSessionFiles(paths: ProjectPaths): string[] {
  if (!fs.existsSync(paths.sessionsDir)) return [];
  const dirs = fs
    .readdirSync(paths.sessionsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(paths.sessionsDir, e.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return dirs.length ? listFileStates(paths, dirs[0].name).map((s) => s.file) : [];
}

function cmdReviewContext(args: string[]): number {
  const { values } = parse(args, { diff: { type: "string" } });
  const paths = configuredPaths(values);
  const compiled = loadCompiled(paths);
  const ref: string = values.diff ?? "HEAD";
  const inGit = git(paths.root, ["rev-parse", "--is-inside-work-tree"]).status === 0;

  let candidates: string[];
  if (inGit) {
    const diffNames = git(paths.root, ["diff", "--name-only", "--relative", ref]);
    // 最初のコミット前など、基準がないときは追跡中のファイルすべてを対象にする
    const changed = diffNames.status === 0 ? diffNames.stdout.split("\n").filter(Boolean) : gitLines(paths.root, ["ls-files"]);
    candidates = [...changed, ...gitLines(paths.root, ["ls-files", "--others", "--exclude-standard"])];
  } else {
    candidates = latestSessionFiles(paths);
  }
  const files = [...new Set(candidates)].filter(
    (f) => languageOf(f) && fs.existsSync(path.join(paths.root, f)) && !f.startsWith(".torus/"),
  );
  if (files.length === 0) {
    out(t("cli.review.noFiles"));
    return 0;
  }

  const result = check(paths, compiled, { paths: files });
  out(t("cli.review.title", { count: files.length }));
  for (const file of files) {
    out();
    out(`## ${file}`);
    const layers = guessLayers(file);
    out(t("cli.review.layers", { layers: layers.length ? layers.join(t("list.sep")) : t("cli.review.noLayers") }));
    out(reviewPointsFor(compiled, file));
    const mine = result.findings.filter((f) => f.file === file);
    out(t("cli.review.static"));
    if (mine.length === 0) out(t("cli.review.noFindings"));
    for (const f of mine) out(`- L${f.line} ${f.severity}${f.blocking ? ` ${t("label.mandatoryTag")}` : ""} [${f.principle}] ${findingMessage(f)}`);
  }
  for (const e of result.errors) out(t("label.note", { text: displayNotice(e) }));
  if (inGit) {
    const diff = git(paths.root, ["diff", ref, "--", ...files]);
    const lines = diff.status === 0 ? diff.stdout.split("\n") : [];
    out();
    out("## git diff");
    if (lines.length > 400) {
      out(lines.slice(0, 400).join("\n"));
      out(t("cli.review.truncated", { total: lines.length }));
    } else {
      out(lines.join("\n").trimEnd() || t("cli.review.noDiff"));
    }
  }
  return 0;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** フックは何があっても利用者のセッションを壊さない。例外はログに残して 0 で終わる */
async function cmdHook(args: string[]): Promise<number> {
  let event = "";
  try {
    event = args[0] ?? "";
    let input: any = {};
    try {
      input = JSON.parse(await readStdin());
    } catch {
      input = {};
    }
    const result = runHook(event, input, process.env);
    if (result.stdout) process.stdout.write(result.stdout + "\n");
    return result.exitCode;
  } catch (err) {
    try {
      const root = findProjectRoot(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
      if (root) {
        const log = path.join(projectPaths(root).cacheDir, "hook-errors.log");
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.appendFileSync(log, `${new Date().toISOString()}\t${event}\t${(err as Error).stack ?? err}\n`);
      }
    } catch {
      // ログも書けないときは黙って終わる
    }
    return 0;
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      out(usage().trimEnd());
      return 0;
    case "init":
      return cmdInit(rest);
    case "styles":
      return cmdStyles(rest);
    case "style":
      return cmdStyle(rest);
    case "status":
      return cmdStatus(rest);
    case "principles":
      return cmdPrinciples(rest);
    case "explain":
      return cmdExplain(rest);
    case "check":
      return cmdCheck(rest);
    case "audit":
      return cmdAudit(rest);
    case "update":
      return cmdUpdate(rest);
    case "lock":
      return cmdLock(rest);
    case "export":
      return cmdExport(rest);
    case "review-context":
      return cmdReviewContext(rest);
    case "hook":
      return cmdHook(rest);
    case "mcp":
      runMcpServer();
      return -1;
    default:
      throw new Error(t("cli.err.unknownCommand", { command }));
  }
}

/** Strip just the product locale option, honoring the existing -- positional terminator. */
function languageOption(argv: string[]): { args: string[]; lang?: Lang } {
  const args: string[] = [];
  let lang: Lang | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      args.push(...argv.slice(i));
      break;
    }
    if (arg !== "--lang" && !arg.startsWith("--lang=")) {
      args.push(arg);
      continue;
    }
    if (lang) throw new Error(t("cli.err.repeatedLanguage"));
    const value = arg === "--lang" ? argv[++i] : arg.slice("--lang=".length);
    if (value !== "en" && value !== "ja") throw new Error(t("cli.err.language"));
    lang = value;
  }
  return { args, lang };
}

let language = resolveLanguage();
try {
  const opts = languageOption(process.argv.slice(2));
  language = opts.lang ?? language;
  const code = await withLanguage(language, () => main(opts.args));
  if (code >= 0) process.exitCode = code;
} catch (err) {
  const message = withLanguage(language, () => t("cli.errorPrefix", { message: (err as Error).message }));
  process.stderr.write(message + "\n");
  process.exitCode = 2;
}
