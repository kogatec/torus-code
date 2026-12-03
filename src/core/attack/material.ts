import fs from "node:fs";
import path from "node:path";
import { git } from "../git.ts";
import { t } from "../i18n.ts";
import { languageOf, type Language, type ProjectPaths } from "../paths.ts";
import type { Profile } from "../profile.ts";
import { listFileStates } from "../session.ts";
import { detectAreas } from "./areas.ts";
import { ATTACK_LIMITS, ATTACK_TEST_DIR } from "./limits.ts";
import { activeCount, readRegistry } from "./registry.ts";
import { RUNNERS } from "./runner.ts";
import type { AreaCategory, AreaHit, AttackEntry } from "./types.ts";

const MATERIAL_MAX_FILES = 500;
const MATERIAL_BUDGET_MS = 10_000;
const DIFF_MAX_LINES = 400;

export interface ChangedFiles {
  /** 対応言語の、今も存在する変更ファイル（.torus/ は除く） */
  files: string[];
  inGit: boolean;
  /** git でないとき、セッションで新規に作ったファイル */
  newFiles: Set<string>;
}

function gitLines(root: string, args: string[]): string[] {
  const r = git(root, args);
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

/** 最新のセッションで触ったファイル（git でないとき） */
function latestSession(paths: ProjectPaths): { file: string; existedAtStart?: boolean }[] {
  if (!fs.existsSync(paths.sessionsDir)) return [];
  const newest = fs
    .readdirSync(paths.sessionsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(paths.sessionsDir, e.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)[0];
  return newest ? listFileStates(paths, newest.name) : [];
}

/** HEAD（または ref）との差分と未追跡ファイル。git でなければ最新のセッションで触ったファイル。review-context と同じ決め方 */
export function changedFiles(paths: ProjectPaths, ref: string): ChangedFiles {
  const inGit = git(paths.root, ["rev-parse", "--is-inside-work-tree"]).status === 0;
  let candidates: string[];
  let newFiles = new Set<string>();
  if (inGit) {
    const diffNames = git(paths.root, ["diff", "--name-only", "--relative", ref]);
    const changed = diffNames.status === 0 ? diffNames.stdout.split("\n").filter(Boolean) : gitLines(paths.root, ["ls-files"]);
    candidates = [...changed, ...gitLines(paths.root, ["ls-files", "--others", "--exclude-standard"])];
  } else {
    const states = latestSession(paths);
    candidates = states.map((s) => s.file);
    newFiles = new Set(states.filter((s) => s.existedAtStart === false).map((s) => s.file));
  }
  const files = [...new Set(candidates)].filter(
    (f) => languageOf(f) && fs.existsSync(path.join(paths.root, f)) && !f.startsWith(".torus/"),
  );
  return { files, inGit, newFiles };
}

interface MaterialFile {
  file: string;
  language: Language;
  areas: AreaCategory[];
  hits: { category: AreaCategory; via: "path" | "line"; line?: number; text?: string }[];
}

export interface Material {
  version: 1;
  ref: string;
  mode: string;
  files: MaterialFile[];
  existing: { id: string; status: string; title: string; targets: string[] }[];
  limits: {
    maxTestsPerRound: number;
    perTestTimeoutSec: number;
    totalTimeoutSec: number;
    maxRounds: number;
    remainingTests: number;
  };
  runners: Record<Language, string | null>;
  testDir: string;
  /** 重要領域に当たるファイルのうち、まだ git に登録していない新しいファイル（差分には出ないので、全体を Read で読む） */
  untracked: string[];
  diff: string;
}

function runnerNames(): Record<Language, string | null> {
  const name = (lang: Language): string | null => {
    const spec = RUNNERS[lang];
    if (!spec) return null;
    return lang === "typescript" || lang === "javascript" ? "node" : spec.file();
  };
  return {
    typescript: name("typescript"),
    javascript: name("javascript"),
    python: name("python"),
    rust: name("rust"),
    go: name("go"),
    java: name("java"),
  };
}

function groupByFile(files: string[], hits: AreaHit[]): MaterialFile[] {
  return files.map((file) => {
    const mine = hits.filter((h) => h.file === file);
    return {
      file,
      language: languageOf(file) as Language,
      areas: [...new Set(mine.map((h) => h.category))],
      hits: mine.map(({ category, via, line, text }) => ({ category, via, ...(line !== undefined ? { line } : {}), ...(text !== undefined ? { text } : {}) })),
    };
  });
}

function diffOf(paths: ProjectPaths, ref: string, files: string[]): string {
  if (files.length === 0) return "";
  const out = git(paths.root, ["diff", ref, "--", ...files]);
  const lines = out.status === 0 ? out.stdout.split("\n") : [];
  if (lines.length <= DIFF_MAX_LINES) return lines.join("\n").trimEnd();
  return `${lines.slice(0, DIFF_MAX_LINES).join("\n")}\n${t("cli.review.truncated", { total: lines.length })}`;
}

/** 攻撃役に渡す材料を集める（重要領域の判定は決定的。AI は使わない） */
export function collectMaterial(paths: ProjectPaths, profile: Pick<Profile, "attackMode">, ref: string): Material {
  const changed = changedFiles(paths, ref);
  const hits = detectAreas(paths.root, changed.inGit ? ref : null, changed.files, {
    maxFiles: MATERIAL_MAX_FILES,
    budgetMs: MATERIAL_BUDGET_MS,
    newFiles: changed.newFiles,
  });
  const files = groupByFile(changed.files, hits);
  const registry = readRegistry(paths);
  const hot = files.filter((f) => f.areas.length > 0).map((f) => f.file);
  return {
    version: 1,
    ref,
    mode: profile.attackMode ?? "auto",
    files,
    existing: registry.attacks.map((a: AttackEntry) => ({ id: a.id, status: a.status, title: a.title, targets: a.targets })),
    limits: {
      maxTestsPerRound: ATTACK_LIMITS.maxTestsPerRound,
      perTestTimeoutSec: ATTACK_LIMITS.perTestTimeoutSec,
      totalTimeoutSec: ATTACK_LIMITS.totalTimeoutSec,
      maxRounds: ATTACK_LIMITS.maxRounds,
      remainingTests: Math.max(0, Math.min(ATTACK_LIMITS.maxTestsPerRound, ATTACK_LIMITS.maxActive - activeCount(registry))),
    },
    runners: runnerNames(),
    testDir: ATTACK_TEST_DIR,
    untracked: changed.inGit ? hot.filter((f) => git(paths.root, ["ls-files", "--error-unmatch", "--", f]).status !== 0) : [],
    diff: changed.inGit ? diffOf(paths, ref, hot) : "",
  };
}

function hitLine(file: MaterialFile): string[] {
  return file.hits.map((h) =>
    h.via === "line"
      ? t("cli.attack.hit.line", { file: file.file, category: h.category, line: h.line ?? 0, text: h.text ?? "" })
      : t("cli.attack.hit.path", { file: file.file, category: h.category }),
  );
}

function templatesFor(files: MaterialFile[]): string[] {
  const langs = new Set(files.map((f) => f.language));
  const out: string[] = [];
  if (langs.has("typescript") || langs.has("javascript")) out.push(t("cli.attack.template.js"));
  if (langs.has("python")) out.push(t("cli.attack.template.py"));
  return out.length ? out : [t("attack.reason.runner-unsupported")];
}

/** 材料の人が読む形（設計 §5.1） */
export function renderMaterial(m: Material): string {
  const lines: string[] = [t("cli.attack.materialTitle", { count: m.files.length }), "", t("cli.attack.areas")];
  const hits = m.files.flatMap(hitLine);
  lines.push(...(hits.length ? hits : [t("cli.attack.noAreas")]));
  const languages = (Object.entries(m.runners) as [Language, string | null][]).filter(([, r]) => r).map(([l]) => l);
  lines.push(
    t("cli.attack.scope"),
    t("cli.attack.scope.dir", { dir: m.testDir, languages: languages.join(t("list.sep")) }),
    t("cli.attack.scope.limits", { max: m.limits.remainingTests, timeout: m.limits.perTestTimeoutSec }),
    t("cli.attack.existing"),
  );
  lines.push(...(m.existing.length ? m.existing.map((a) => t("cli.attack.existing.item", { id: a.id, status: a.status, title: a.title, targets: a.targets.join(t("list.sep")) })) : [t("cli.attack.existing.none")]));
  lines.push(t("cli.attack.template"), ...templatesFor(m.files), t("cli.attack.next"));
  const hot = m.files.filter((f) => f.areas.length > 0).map((f) => f.file);
  lines.push(t("cli.attack.diff", { max: DIFF_MAX_LINES }));
  if (hot.length && m.diff) lines.push(m.diff);
  if (m.untracked.length > 0) lines.push(t("cli.attack.newFiles"), ...m.untracked.map((f) => `- ${f}`));
  if (!(hot.length && m.diff) && m.untracked.length === 0) lines.push(t("cli.attack.noDiff"));
  return lines.join("\n");
}
