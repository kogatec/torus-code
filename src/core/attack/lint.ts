import { t } from "../i18n.ts";

/** 拒否の理由（辞書のキー attack.lint.<code> に対応する） */
export type LintCode =
  | "too-large"
  | "process-spawn"
  | "env-read"
  | "env-file"
  | "config-read"
  | "external-url"
  | "fs-delete"
  | "fs-write"
  | "dynamic-code"
  | "forced-exit"
  | "skip-test";

export interface LintIssue {
  code: LintCode;
  line: number;
  /** 利用者に見せる理由（辞書から） */
  message: string;
}

const MAX_SOURCE_BYTES = 64 * 1024;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** 書き込み・削除の対象が一時フォルダの中だと、静的に分かる印 */
const TMP_MARKER = /os\.tmpdir\(\)|\btmp_path\b|\btmpdir\b|tempfile\.|\bmkdtemp/;

/** 単純な規則：正規表現に当たる行があれば拒否 */
const SIMPLE_RULES: { code: LintCode; re: RegExp }[] = [
  { code: "process-spawn", re: /\bchild_process\b|\bsubprocess\b|\bos\.(system|popen|spawn\w*|exec\w*)\b|\bexec\.Command\b/ },
  { code: "env-read", re: /\bos\.environ\b|\bos\.getenv\b|\bfrom\s+os\s+import\s+[^\n]*\b(environ|getenv)\b|\bDeno\.env\b|\bprocess\s*\[|from\s+["'](node:)?process["']/ },
  { code: "env-file", re: /\bdotenv\b|\bloadEnvFile\b|["'`][^"'`\s]*\.env(\.[A-Za-z]+)?["'`]/ },
  { code: "config-read", re: /\b(readFile|readFileSync|readTextFile|open)\s*\([^)\n]*\.(json|ya?ml|toml|ini|env)\b/ },
  { code: "dynamic-code", re: /\beval\s*\(|\bnew\s+Function\s*\(|(^|[^.\w])Function\s*\(|\bexec\s*\(|\b__import__\s*\(/ },
  { code: "forced-exit", re: /\bprocess\.(exit|exitCode|abort|reallyExit|kill)\b|\bsys\.exit\b|\bos\._exit\b|\bSystemExit\b|\b(quit|exit)\s*\(\s*\)/ },
  { code: "skip-test", re: /\.(skip|todo|only)\s*\(|\{\s*(skip|todo)\b|\b(skip|todo)\s*:\s*(true|["'`])|\bpytest\.(mark\.(skip|skipif|xfail)|skip|xfail)\b/ },
  { code: "dynamic-code", re: /\b(import|require)\s*\(\s*(?!(["'])[^"'`$]*\2\s*\))/ },
];

const WRITE_CALL =
  /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|rename|renameSync|copyFile|copyFileSync|cpSync|mkdir|mkdirSync|truncate|truncateSync|symlink|symlinkSync|write_text|write_bytes|copytree|copyfile)\s*\(|\bopen\s*\((?=[^)\n]*,\s*(?:mode\s*=\s*)?["'][rbt]*[wax+])/g;
const DELETE_CALL = /\b(rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rmtree)\s*\(|\bos\.(remove|removedirs)\s*\(/g;

/** 呼び出しの最初の引数の文字列（括弧の釣り合いを見て、最初の , か ) まで） */
function firstArgument(source: string, openParen: number): string {
  let depth = 0;
  for (let i = openParen; i < source.length; i++) {
    const c = source[i];
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openParen + 1, i);
    } else if (c === "," && depth === 1) return source.slice(openParen + 1, i);
  }
  return source.slice(openParen + 1);
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

/** pathlib のように、対象が呼び出しの前（レシーバ）にあるものは、その行全体で判断する */
function isMethodStyle(name: string): boolean {
  return name === "write_text" || name === "write_bytes" || name === "unlink";
}

function lineText(source: string, index: number): string {
  const start = source.lastIndexOf("\n", index) + 1;
  const end = source.indexOf("\n", index);
  return source.slice(start, end < 0 ? source.length : end);
}

/** 書き込み・削除の呼び出しで、対象が一時フォルダの中だと分からないものを見つける（静的に判断できないものは拒否側） */
function mutationIssues(source: string, call: RegExp, code: LintCode): { code: LintCode; line: number }[] {
  const issues: { code: LintCode; line: number }[] = [];
  for (const m of source.matchAll(call)) {
    const at = m.index ?? 0;
    const open = at + m[0].length - 1;
    const target = isMethodStyle(m[1] ?? "") ? lineText(source, at) : firstArgument(source, open);
    if (!TMP_MARKER.test(target)) issues.push({ code, line: lineOf(source, at) });
  }
  return issues;
}

function envReadIssues(source: string): { code: LintCode; line: number }[] {
  const issues: { code: LintCode; line: number }[] = [];
  for (const m of source.matchAll(/\bprocess\.env\b(\.TORUS_ATTACK\b|\[\s*["']TORUS_ATTACK["']\s*\])?/g)) {
    if (!m[1]) issues.push({ code: "env-read", line: lineOf(source, m.index ?? 0) });
  }
  return issues;
}

function urlIssues(source: string): { code: LintCode; line: number }[] {
  const issues: { code: LintCode; line: number }[] = [];
  for (const m of source.matchAll(/\b(?:https?|wss?|ftp):\/\/(\[[^\]]*\]|[^/\s'"`:?#\\]*)/g)) {
    if (!LOCAL_HOSTS.has(m[1].toLowerCase())) issues.push({ code: "external-url", line: lineOf(source, m.index ?? 0) });
  }
  return issues;
}

function simpleIssues(source: string): { code: LintCode; line: number }[] {
  const issues: { code: LintCode; line: number }[] = [];
  const lines = source.split("\n");
  lines.forEach((text, i) => {
    for (const rule of SIMPLE_RULES) if (rule.re.test(text)) issues.push({ code: rule.code, line: i + 1 });
  });
  return issues;
}

/**
 * 攻撃テストの静的検査（設計 §6.4）。拒否する理由を返す（空なら通る）。
 * 完全ではない。隔離の本体は実行環境（runner.ts）で、これは明らかな逸脱を早く止めるためのもの
 */
export function lintAttackSource(source: string): LintIssue[] {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return [{ code: "too-large", line: 1, message: t("attack.lint.too-large") }];
  const found = [
    ...simpleIssues(source),
    ...envReadIssues(source),
    ...urlIssues(source),
    ...mutationIssues(source, DELETE_CALL, "fs-delete"),
    ...mutationIssues(source, WRITE_CALL, "fs-write"),
  ];
  const seen = new Set<string>();
  return found
    .filter((i) => !seen.has(`${i.code}:${i.line}`) && seen.add(`${i.code}:${i.line}`))
    .sort((a, b) => a.line - b.line)
    .map((i) => ({ ...i, message: t(`attack.lint.${i.code}`, { line: i.line }) }));
}
