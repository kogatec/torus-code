import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { findProjectRoot, projectPaths, type ProjectPaths } from "../core/paths.ts";
import { t } from "../core/i18n.ts";
import { isOneOf } from "../core/shape.ts";

/** コマンドに共通の道具（引数の解析・出力・プロジェクトの場所） */

/** 使い方の文 */
export const usage = (): string => t("cli.usage");

/** どのコマンドでも使えるオプション */
const COMMON_OPTIONS = {
  project: { type: "string" },
  "torus-dir": { type: "string" },
} as const;

/** どのコマンドの解析結果にもある値 */
export interface CommonValues {
  project?: string;
  "torus-dir"?: string;
}

/** オプション1つの指定（node:util の parseArgs と同じ形） */
export interface OptionSpec {
  type: "string" | "boolean";
  multiple?: boolean;
}

type ScalarOf<S extends OptionSpec> = S["type"] extends "string" ? string : boolean;
type ValueOf<S extends OptionSpec> = S["multiple"] extends true ? ScalarOf<S>[] : ScalarOf<S>;

/** 解析したオプションの値。指定（options）から型が決まる */
export type ParsedValues<O extends Record<string, OptionSpec>> = { [K in keyof O]?: ValueOf<O[K]> } & CommonValues;

/** 引数を解析する。知らないオプションや、型の違う値はエラーにする */
export function parse<const O extends Record<string, OptionSpec>>(
  args: string[],
  options: O,
): { values: ParsedValues<O>; positionals: string[] } {
  try {
    const { values, positionals } = parseArgs({
      args,
      options: { ...COMMON_OPTIONS, ...options },
      allowPositionals: true,
      strict: true,
    });
    // strict の parseArgs は、options の type・multiple のとおりの値だけを返す（違えば投げる）ので、その型として扱える
    return { values: values as ParsedValues<O>, positionals };
  } catch (err) {
    throw new Error(t("cli.err.options", { message: (err as Error).message }));
  }
}

/** 標準出力に1行書く */
export function out(text = ""): void {
  process.stdout.write(text + "\n");
}

/** 設定を探し始める場所（--project、なければ今の場所） */
export function startDir(values: CommonValues): string {
  return path.resolve(values.project ?? process.cwd());
}

/** 設定済みのプロジェクトの paths。見つからなければエラー */
export function configuredPaths(values: CommonValues): ProjectPaths {
  const start = startDir(values);
  const torusDir = values["torus-dir"];
  if (torusDir) {
    const paths = projectPaths(start, path.resolve(torusDir));
    if (!fs.existsSync(paths.profile)) throw new Error(t("cli.err.notConfigured"));
    return paths;
  }
  const root = findProjectRoot(start);
  if (!root) throw new Error(t("cli.err.notConfigured"));
  return projectPaths(root);
}

/** 選択肢のオプションを確かめる（指定がなければ undefined、許さない値ならエラー） */
export function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined) return undefined;
  if (!isOneOf(value, allowed)) throw new Error(t("cli.err.oneOf", { name, allowed: allowed.join(" / "), value }));
  return value;
}

/** 送信の知らせ。--json のときは stdout の JSON を壊さないよう stderr に出す */
export function printNotices(lines: string[], json: boolean): void {
  for (const line of lines) {
    if (json) process.stderr.write(line + "\n");
    else out(line);
  }
}
