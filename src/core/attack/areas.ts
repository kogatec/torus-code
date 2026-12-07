import fs from "node:fs";
import path from "node:path";
import { git } from "../git.ts";
import { languageOf, type Language } from "../paths.ts";
import type { AreaCategory, AreaHit } from "./types.ts";

/** 行のパターン。also があれば、同じ行にそれにも当たるときだけ当たる。not があれば、それに当たる行は外す。langs があればその言語のファイルだけ */
interface LinePattern {
  re: RegExp;
  also?: RegExp;
  not?: RegExp;
  langs?: Language[];
}
interface AreaDef {
  path: RegExp;
  lines: LinePattern[];
}

const JS: Language[] = ["typescript", "javascript"];

/** 重要領域の判定表（設計 §4）。ここにない読み取り（SELECT など）は対象外で、SQL の組み立ては既存の SEC-INJ-002 が見る */
export const AREAS: Record<AreaCategory, AreaDef> = {
  auth: {
    path: /(^|\/)(auth\w*|login|logout|session\w*|permissions?|rbac|acl|guards?|policies|policy|oauth|jwt)(\/|\.|-|_)/i,
    lines: [
      { re: /\b(isAdmin|is_admin|hasRole|has_role|authorize|checkPermission|check_permission|req\.user|currentUser|current_user)\b/ },
      { re: /jwt\.(sign|verify)/, langs: JS },
      { re: /@login_required|@permission_required/, langs: ["python"] },
      { re: /\.Context\(\)\.Value\(.*[Uu]ser/, langs: ["go"] },
      { re: /@PreAuthorize|@Secured/, langs: ["java"] },
      { re: /\bClaims\b/, langs: ["rust"] },
    ],
  },
  payment: {
    path: /(^|\/)(payments?|billing|checkout|charges?|invoices?|refunds?|orders?|wallet|ledger)(\/|\.|-|_)/i,
    lines: [
      { re: /\b(charge|refund|payout|transfer|capture|amount|balance|price|idempotency[-_ ]?key)\b/, also: /[=(:+-]/ },
      { re: /stripe\.|paymentIntents?\./ },
    ],
  },
  external_api: {
    path: /(^|\/)(clients?|integrations?|webhooks?|adapters?|gateway)(\/|\.|-|_)/i,
    lines: [
      { re: /\b(fetch|axios|requests\.(get|post|put|delete)|http\.(Get|Post)|reqwest::|HttpClient|RestTemplate|urllib\.request)\b/ },
      { re: /https?:\/\/[^'"\s]+/ },
      { re: /x-.*-signature/i },
    ],
  },
  db_write: {
    path: /(^|\/)(migrations?|repositor(y|ies)|dao|models?|db|database)(\/|\.|-|_)/i,
    lines: [
      { re: /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|UPSERT|REPLACE\s+INTO)\b/i },
      // ハッシュの update（createHash(...).update(...)・hash.update(...)）と Object.create(...) は DB の書き込みではない
      { re: /\.(save|create|createMany|update|updateMany|upsert|delete|destroy|bulkCreate)\(/, not: /\b(createHash|createHmac)\(|\b(hash|hmac|hasher)\.update\(|\bObject\.create\(/ },
      // add・commit・merge は Python の ORM（SQLAlchemy の session.add など）。JS では Set・Map・classList などに多い
      { re: /\.(add|commit|merge|bulk_create)\(/, langs: ["python"] },
      { re: /diesel::(insert|update|delete)|sqlx::query!?\(\s*"(INSERT|UPDATE|DELETE)/, langs: ["rust"] },
      { re: /@Transactional|\.persist\(/, langs: ["java"] },
    ],
  },
  crypto: {
    path: /(^|\/)(crypto|signing|signatures?|keys?|secrets?|tokens?|hash\w*)(\/|\.|-|_)/i,
    lines: [
      { re: /\b(createHmac|createSign|createVerify|timingSafeEqual|hmac|pbkdf2|bcrypt|argon2|scrypt|AES|RSA|ed25519|sign|verify)\b/ },
      { re: /\b(Math\.random|rand::random|random\.random)\b/, also: /token|secret|key/ },
      { re: /hashlib\.(md5|sha1)/, langs: ["python"] },
      { re: /crypto\/(md5|sha1)/, langs: ["go"] },
    ],
  },
};

export interface DetectOptions {
  /** 見るファイル数の上限（既定 20） */
  maxFiles?: number;
  /** 合計の時間の上限（ミリ秒。既定 300） */
  budgetMs?: number;
  /** git でないとき、全行を見るファイル（セッションで新規に作ったもの） */
  newFiles?: ReadonlySet<string>;
}

const MAX_FILE_BYTES = 200 * 1024;
const MAX_LINES = 5000;
const MAX_TEXT = 160;
const DEFAULT_MAX_FILES = 20;
const DEFAULT_BUDGET_MS = 300;
const MAX_LINE_HITS_PER_FILE = 5;

interface AddedLine {
  line: number;
  text: string;
}

/** git diff -U0 の出力から、足された行（新しい側の行番号つき）を取り出す */
function parseAddedLines(diff: string): AddedLine[] {
  const added: AddedLine[] = [];
  let next = 0;
  for (const raw of diff.split("\n")) {
    const hunk = /^@@ -\S+ \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
    } else if (next > 0 && raw.startsWith("+") && !raw.startsWith("+++")) {
      added.push({ line: next, text: raw.slice(1) });
      next += 1;
    }
  }
  return added;
}

function allLines(content: string): AddedLine[] {
  return content.split("\n").slice(0, MAX_LINES).map((text, i) => ({ line: i + 1, text }));
}

interface ScanTarget {
  root: string;
  ref: string | null;
  file: string;
  content: string;
  opts: DetectOptions;
}

/** 見る行：git なら追加された行（追跡していない・基準がない新規ファイルは全行）。git でなければ、新規ファイルだけ全行 */
function linesToScan({ root, ref, file, content, opts }: ScanTarget): AddedLine[] {
  if (ref === null) return opts.newFiles?.has(file) ? allLines(content) : [];
  const tracked = git(root, ["ls-files", "--error-unmatch", "--", file]).status === 0;
  if (!tracked) return allLines(content);
  const diff = git(root, ["diff", "-U0", "--relative", ref, "--", file]);
  if (diff.status !== 0) return allLines(content);
  return parseAddedLines(diff.stdout).slice(0, MAX_LINES);
}

function lineMatches(p: LinePattern, text: string, lang: Language | null): boolean {
  if (p.langs && (lang === null || !p.langs.includes(lang))) return false;
  if (!p.re.test(text)) return false;
  const withAlso = p.also === undefined || p.also.test(text);
  const notExcluded = p.not === undefined || !p.not.test(text);
  return withAlso && notExcluded;
}

const DEFS = Object.entries(AREAS) as [AreaCategory, AreaDef][];

function readSmall(abs: string): string | null {
  try {
    if (fs.statSync(abs).size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

/** 1つのファイルの当たり（パス、続いて追加された行） */
function hitsOfFile(target: ScanTarget): AreaHit[] {
  const { file } = target;
  const lang = languageOf(file);
  const rel = file.split(path.sep).join("/");
  const hits: AreaHit[] = DEFS.filter(([, def]) => def.path.test(rel)).map(([category]) => ({ file, category, via: "path" }));
  let lineHits = 0;
  for (const { line, text } of linesToScan(target)) {
    if (lineHits >= MAX_LINE_HITS_PER_FILE) break;
    const found = DEFS.filter(([, def]) => def.lines.some((p) => lineMatches(p, text, lang)));
    if (found.length === 0) continue;
    for (const [category] of found) hits.push({ file, category, via: "line", line, text: text.trim().slice(0, MAX_TEXT) });
    lineHits += 1;
  }
  return hits;
}

/**
 * 変更したファイルのうち、重要領域に当たるものを返す（決定的。フックの中でも使うので、見る量と時間に上限がある）。
 * 上限を超えた分は「当たらなかった」ことにする（誤って止めるより、見逃す側に倒す）。
 * ref：差分の基準（git でなければ null）
 */
export function detectAreas(root: string, ref: string | null, files: string[], opts: DetectOptions = {}): AreaHit[] {
  const started = Date.now();
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const hits: AreaHit[] = [];
  for (const file of files.slice(0, opts.maxFiles ?? DEFAULT_MAX_FILES)) {
    if (Date.now() - started > budgetMs) break;
    const content = readSmall(path.join(root, file));
    hits.push(...hitsOfFile({ root, ref, file, content: content ?? "", opts }).filter((h) => content !== null || h.via === "path"));
  }
  return hits;
}
