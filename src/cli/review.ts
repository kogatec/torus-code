import fs from "node:fs";
import path from "node:path";
import { check } from "../core/checker.ts";
import { git, gitNames } from "../core/git.ts";
import { languageOf, type ProjectPaths } from "../core/paths.ts";
import { guessLayers, reviewPointsFor } from "../core/render.ts";
import { loadCompiled } from "../core/resolve.ts";
import { listFileStates } from "../core/session.ts";
import { t } from "../core/i18n.ts";
import { parse, out, configuredPaths } from "./common.ts";

/** レビュー役に渡す材料（review-context） */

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

/** レビュー役に渡す材料（変えたファイル・観点・指摘・差分）を出す（`torus review-context`） */
export function cmdReviewContext(args: string[]): number {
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
