import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { attackMaterial, attackRecord, attackRun, attackStatus, attackWaive, attackWindow, type AttackArgs } from "./core/attack/commands.ts";
import { assertPackEntitlements, renderCloudStatus, reportResult } from "./core/cloud-ops.ts";
import { check, type CheckResult, type Finding } from "./core/checker.ts";
import { exportAgentsMd, exportCursorRules, exportGitHook } from "./core/exporters.ts";
import { git, gitNames } from "./core/git.ts";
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
import { checkStaged } from "./core/staged.ts";
import { runHook } from "./hooks.ts";
import { runMcpServer } from "./mcp.ts";
import { dictionaryProblems, initLangSafely, setLang, t } from "./core/i18n.ts";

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
const LANG_CHOICES = ["ja", "en"] as const;
const phaseLabel = (phase: Phase): string => t(`label.phase.${phase}`);

function describeSetup(compiled: Compiled): string[] {
  const primary = compiled.packs.find((p) => p.role === "primary");
  const secondary = compiled.packs.filter((p) => p.role === "secondary");
  const mandatory = compiled.principles.filter((p) => p.level === "mandatory").length;
  return [
    t("cli.setup.primary", { name: primary?.name ?? "", id: primary?.id ?? "" }),
    t("cli.setup.secondary", {
      list: secondary.length
        ? secondary.map((p) => t("cli.setup.secondaryItem", { name: p.name, id: p.id, weight: p.weight })).join(t("list.sep"))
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
  packs.forEach((p, i) => out(t("cli.prompt.styleItem", { n: i + 1, name: p.name, id: p.id })));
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
    lang: { type: "string" },
    force: { type: "boolean" },
  });
  const lang = oneOf(values.lang, LANG_CHOICES, "--lang");
  if (lang) setLang(lang);
  const root = startDir(values);
  const paths = projectPaths(root, values["torus-dir"] ? path.resolve(values["torus-dir"]) : undefined);
  let choice: StyleChoice;
  if (values.primary) {
    choice = {
      primary: values.primary,
      secondary: parseSecondary(values.secondary ?? []),
      phase: oneOf(values.phase, PHASES, "--phase"),
      review: oneOf(values.review, REVIEWS, "--review"),
      lang,
    };
  } else if (process.stdin.isTTY) {
    choice = await promptChoice();
    choice.review = oneOf(values.review, REVIEWS, "--review");
    choice.lang = lang;
  } else {
    process.stderr.write(t("cli.errorPrefix", { message: t("cli.err.needPrimary") }) + "\n\n" + usage());
    return 2;
  }
  await assertPackEntitlements(paths, [choice.primary, ...choice.secondary.map((s) => s.pack)]);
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
          tier: p.tier ?? "free",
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

async function cmdStyle(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    primary: { type: "string" },
    secondary: { type: "string", multiple: true },
    phase: { type: "string" },
    review: { type: "string" },
    lang: { type: "string" },
  });
  const lang = oneOf(values.lang, LANG_CHOICES, "--lang");
  if (lang) setLang(lang);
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
  change.lang = lang;
  if (!change.primary && !change.secondary && !change.phase && !change.review && !change.lang) {
    throw new Error(t("cli.err.styleNothing"));
  }
  await assertPackEntitlements(paths, [...(change.primary ? [change.primary] : []), ...(change.secondary ?? []).map((s) => s.pack)]);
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
  for (const problem of lock.problems) out(`  - ${problem}`);
  if (compiled.warnings.length) {
    out(t("cli.status.warnings"));
    for (const w of compiled.warnings) out(`  - ${w}`);
  }
  if (compiled.skipped.length) {
    out(t("cli.status.skipped"));
    for (const s of compiled.skipped) out(t("cli.status.skippedItem", { id: s.id, reason: s.reason }));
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
    for (const p of compiled.principles) out(`[${p.id}] ${levelLabel(p.level)} ${p.summary}`);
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

/** 送信の知らせ。--json のときは stdout の JSON を壊さないよう stderr に出す */
function printNotices(lines: string[], json: boolean): void {
  for (const line of lines) {
    if (json) process.stderr.write(line + "\n");
    else out(line);
  }
}

async function cmdCheck(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    diff: { type: "string" },
    changed: { type: "boolean" },
    staged: { type: "boolean" },
    json: { type: "boolean" },
    report: { type: "boolean" },
    "fail-on": { type: "string" },
  });
  const failOn = oneOf(values["fail-on"], ["blocking", "error", "warning", "never"] as const, "--fail-on") ?? "blocking";
  const otherTargets = [positionals.length > 0, values.diff !== undefined, Boolean(values.changed)];
  if (values.staged && otherTargets.some(Boolean)) {
    throw new Error(t("cli.err.stagedAlone"));
  }
  const paths = configuredPaths(values);
  const compiled = loadCompiled(paths);
  const diffBase: string | undefined = values.diff ?? (values.changed ? "HEAD" : undefined);
  const result = values.staged
    ? checkStaged(paths, compiled)
    : check(paths, compiled, { paths: positionals.map((p) => path.resolve(p)), diffBase });
  out(values.json ? JSON.stringify(result, null, 2) : renderCheckReport(result));
  // 送るのは --report のときだけ（CI 用）。失敗しても終了コードは変えない
  if (values.report) printNotices(await reportResult({ paths, type: "check.completed", result, deltaTotal: null }), Boolean(values.json));
  // 検査そのものを実行できなかったときは、違反がないと確かめられていないので、--fail-on に関係なく通さない
  if (result.errors.length > 0) return 2;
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

async function cmdAudit(args: string[]): Promise<number> {
  const { values } = parse(args, { json: { type: "boolean" }, "no-report": { type: "boolean" } });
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
  // 検査を最後まで実行できなかったときは件数が不完全なので、履歴に残さない（次の監査の増減が狂うため）
  const complete = result.errors.length === 0;
  if (complete) {
    fs.mkdirSync(path.dirname(paths.auditHistory), { recursive: true });
    fs.appendFileSync(paths.auditHistory, JSON.stringify(record) + "\n");
  }
  const notices = values["no-report"]
    ? []
    : await reportResult({ paths, type: "audit.completed", result, deltaTotal: previous && complete ? record.total - previous.total : null });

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
          delta: previous && complete ? record.total - previous.total : null,
          errors: result.errors,
          recorded: complete,
        },
        null,
        2,
      ),
    );
    printNotices(notices, true);
    return complete ? 0 : 2;
  }

  out(t("cli.audit.title", { files: result.filesScanned }));
  out(t("cli.audit.summary", { total: record.total, blocking: result.findings.filter((f) => f.blocking).length }));
  if (!complete) out(t("cli.audit.incomplete"));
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
  if (!complete) {
    out(t("cli.audit.deltaIncomplete"));
  } else if (previous) {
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
  for (const e of result.errors) out(t("label.note", { text: e }));
  printNotices(notices, false);
  return complete ? 0 : 2;
}

async function cmdCloud(args: string[]): Promise<number> {
  const { positionals, values } = parse(args);
  const sub = positionals[0];
  if (sub !== "status") throw new Error(t("cli.err.cloudSub", { sub: sub ?? "" }));
  const paths = configuredPaths(values);
  for (const line of await renderCloudStatus(paths)) out(line);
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
    out(t("cli.update.rules", { value: plan.diff.rulesChanged ? t("label.yes") : t("label.none") }));
    if (plan.diff.localesChanged) out(t("cli.update.locales"));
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

function noSuchBase(ref: string): Error {
  return new Error(`基準 ${ref} が見つかりません（--diff にはコミットかブランチを指定してください）`);
}

/**
 * review-context の対象：基準から変えたファイル。最初のコミット前（HEAD がない）なら、追跡中のファイルすべて。
 * 基準は実在するコミットに限る（打ち間違いで全ファイルが対象になるのを防ぐ）。基準の後ろに -- を置き、
 * 同じ名前のファイルやディレクトリがあっても基準として読ませる。一覧を取れなければ、黙って空にせずエラーにする
 */
function changedSince(root: string, ref: string): string[] {
  if (git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).status !== 0) return gitNames(root, ["ls-files"]) ?? [];
  if (git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status !== 0) throw noSuchBase(ref);
  const names = gitNames(root, ["diff", "--name-only", "--relative", "--end-of-options", ref, "--"]);
  if (names === null) throw new Error(`基準 ${ref} からの変更を一覧できませんでした`);
  return names;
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
  // - で始まる値は、git のオプションとして読まれないよう、最初のコミット前でも受け付けない
  if (ref.startsWith("-")) throw noSuchBase(ref);
  const inGit = git(paths.root, ["rev-parse", "--is-inside-work-tree"]).status === 0;

  let candidates: string[];
  if (inGit) {
    const untracked = gitNames(paths.root, ["ls-files", "--others", "--exclude-standard"]) ?? [];
    candidates = [...changedSince(paths.root, ref), ...untracked];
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
    for (const f of mine) out(`- L${f.line} ${f.severity}${f.blocking ? ` ${t("label.mandatoryTag")}` : ""} [${f.principle}] ${f.message}`);
  }
  for (const e of result.errors) out(t("label.note", { text: e }));
  if (inGit) {
    const diff = git(paths.root, ["--literal-pathspecs", "diff", "--end-of-options", ref, "--", ...files]);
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

const ATTACK_ACTIONS = new Set(["run", "record", "status", "waive", "window"]);

/** `torus attack`：材料の提示・登録・実行・一覧・受け入れ。処理は src/core/attack/ にあり、ここは引数を解釈して振り分けるだけ */
async function cmdAttack(args: string[]): Promise<number> {
  const action = ATTACK_ACTIONS.has(args[0] ?? "") ? args[0] : "";
  const { values, positionals } = parse(action ? args.slice(1) : args, {
    changed: { type: "boolean" },
    diff: { type: "string" },
    json: { type: "boolean" },
    id: { type: "string", multiple: true },
    file: { type: "string" },
    title: { type: "string" },
    category: { type: "string" },
    target: { type: "string", multiple: true },
    scenario: { type: "string" },
    fix: { type: "string" },
    "expect-defended": { type: "boolean" },
    replace: { type: "string" },
    reason: { type: "string" },
    start: { type: "boolean" },
  });
  const paths = configuredPaths(values);
  const given: AttackArgs = { ...values, positionals };
  switch (action) {
    case "run":
      return attackRun(paths, given);
    case "record":
      return attackRecord(paths, given);
    case "status":
      return attackStatus(paths, given);
    case "waive":
      return attackWaive(paths, given);
    case "window":
      return attackWindow(paths, loadCompiled(paths).profile, given);
    default:
      return attackMaterial(paths, loadCompiled(paths).profile, given);
  }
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
    initLangSafely(() => {
      const projectRoot = findProjectRoot(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
      return projectRoot ? projectPaths(projectRoot).profile : undefined;
    });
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

/** 引数の --project / --torus-dir から、言語を決めるために読む profile.yaml の場所を探す（なければ undefined） */
function profileFileFromArgs(argv: string[]): string | undefined {
  const valueOf = (name: string): string | undefined => {
    const i = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (i < 0) return undefined;
    return argv[i].includes("=") ? argv[i].slice(name.length + 1) : argv[i + 1];
  };
  const start = path.resolve(valueOf("--project") ?? process.cwd());
  const torusDir = valueOf("--torus-dir");
  if (torusDir) return projectPaths(start, path.resolve(torusDir)).profile;
  const root = findProjectRoot(start);
  return root ? projectPaths(root).profile : undefined;
}

async function main(argv: string[]): Promise<number> {
  initLangSafely(() => profileFileFromArgs(argv));
  const [command, ...rest] = argv;
  const problems = dictionaryProblems();
  if (problems.length > 0) {
    const detail = problems.map((p) => p.message).join(" ; ");
    if (command === "hook" || command === "mcp") {
      // フックと MCP は失敗させない。一覧の ja が読めなければ何も出さずに終わる（足りない文は ja の辞書に倒れる）
      process.stderr.write(`torus: cannot read the message dictionary / メッセージの辞書を読めません (${detail})\n`);
      if (problems.some((p) => p.lang === "ja") && command === "hook") return 0;
    } else {
      process.stderr.write(
        `torus: cannot read the message dictionaries (locales/ja.json, locales/en.json) / メッセージの辞書（locales/ja.json・en.json）を読めません: ${detail}\n`,
      );
      return 2;
    }
  }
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
    case "cloud":
      return cmdCloud(rest);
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
    case "attack":
      return cmdAttack(rest);
    case "hook":
      return cmdHook(rest);
    case "mcp":
      runMcpServer();
      return -1;
    default:
      throw new Error(t("cli.err.unknownCommand", { command }));
  }
}

try {
  const code = await main(process.argv.slice(2));
  if (code >= 0) process.exitCode = code;
} catch (err) {
  process.stderr.write(t("cli.errorPrefix", { message: (err as Error).message }) + "\n");
  process.exitCode = 2;
}
