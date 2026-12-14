/**
 * 辞書（Project Base と Role の2層）の検証・版の選択・マージ。通信もファイルの読み書きもせず、
 * 入力から結果を返すだけにする。適用できるのは、呼び出し側が版を固定した（pins）辞書だけ。
 * 版の解決も JSON の文字列で受け取り、ここで検証する（検証していない値を適用させない）
 */

export const DICTIONARY_SCHEMA = 1;

export type DictionaryLayer = "project-base" | "role";

export interface DictionaryEntry {
  readonly id: string;
  readonly value: string;
  /** 必須項目は Role で上書きできない。Role の辞書には書けない（常に false） */
  readonly required: boolean;
}

export interface Dictionary {
  readonly schema: typeof DICTIONARY_SCHEMA;
  readonly layer: DictionaryLayer;
  readonly version: string;
  /** 承認済みか。承認しただけでは適用されず、版の固定も必要 */
  readonly approved: boolean;
  readonly entries: readonly DictionaryEntry[];
}

/** 版の一覧。1つの版が1つの JSON の文字列 */
export interface DictionaryVersions {
  readonly base: readonly string[];
  readonly role?: readonly string[];
}

export interface DictionaryPins {
  readonly base?: string;
  readonly role?: string;
}

export interface ResolvedDictionary {
  /** 適用した版。固定していない層は入らない */
  readonly applied: DictionaryPins;
  /** ID の順。入力の並び順によらない */
  readonly entries: readonly DictionaryEntry[];
}

export type DictionaryErrorCode =
  | "INVALID_JSON"
  | "DUPLICATE_KEY"
  | "UNSUPPORTED_SCHEMA"
  | "INVALID_SHAPE"
  | "DUPLICATE_ID"
  | "DUPLICATE_VERSION"
  | "LAYER_MISMATCH"
  | "PIN_NOT_FOUND"
  | "PIN_NOT_APPROVED"
  | "ROLE_WITHOUT_BASE"
  | "REQUIRED_OVERRIDE";

/** 辞書を受け付けられない・適用できないときのエラー。受け取る側は code で判別する */
export class DictionaryError extends Error {
  readonly code: DictionaryErrorCode;
  constructor(code: DictionaryErrorCode, message: string) {
    super(`辞書: ${message}`);
    this.name = "DictionaryError";
    this.code = code;
  }
}

const DICTIONARY_KEYS = ["schema", "layer", "version", "approved", "entries"];
const ENTRY_KEYS: Record<DictionaryLayer, readonly string[]> = {
  "project-base": ["id", "value", "required"],
  role: ["id", "value"],
};
/**
 * ID と版は、英数字を「-」「_」「.」の1文字でつないだ形に限る。ほかの文字体系の見た目が同じ文字や、
 * 幅のない空白を混ぜられないようにする
 */
const NAME = /^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*$/;

/** 重複を確かめるときの形。大文字小文字だけが違う ID で、必須項目とよく似た項目を足せないようにする */
function idKey(id: string): string {
  return id.toLowerCase();
}

function invalid(message: string): never {
  throw new DictionaryError("INVALID_SHAPE", message);
}

/** 2回以上出てくる値を、順に並べて返す（入力の並び順によらず、同じエラーにする） */
function repeated(values: readonly string[]): string[] {
  const sorted = [...values].sort();
  return [...new Set(sorted.filter((v, i) => v === sorted[i - 1]))];
}

/** オブジェクトで、知らないキーがないことを確かめる（required のつづり違いなどを黙って通さない） */
function record(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(`${where} はオブジェクトにしてください`);
  if (Object.keys(value).some((k) => !keys.includes(k))) invalid(`${where} に使えるキーは ${keys.join(", ")} だけです`);
  return value as Record<string, unknown>;
}

function parseEntry(raw: unknown, layer: DictionaryLayer, where: string): DictionaryEntry {
  const entry = record(raw, ENTRY_KEYS[layer], where);
  const { id, value } = entry;
  if (typeof id !== "string" || !NAME.test(id)) invalid(`${where}.id は英数字と、その間の - _ . だけにしてください`);
  if (typeof value !== "string") invalid(`${where}.value は文字列にしてください`);
  // Project Base は省略を認めない。書き忘れた必須項目が、上書きできる任意項目にならないようにする
  const required = layer === "project-base" ? entry.required : false;
  if (typeof required !== "boolean") invalid(`${where}.required は true か false にしてください`);
  return { id, value, required };
}

function parseEntries(raw: unknown, layer: DictionaryLayer): DictionaryEntry[] {
  if (!Array.isArray(raw)) invalid("entries は配列にしてください");
  // 先にすべての形を確かめる。途中で重複を投げると、並び順でエラーの種類が変わる
  const entries = raw.map((item, i) => parseEntry(item, layer, `entries[${i}]`));
  const duplicates = repeated(entries.map((e) => idKey(e.id)));
  if (duplicates.length > 0) throw new DictionaryError("DUPLICATE_ID", `ID が重複しています（${duplicates.join(", ")}）`);
  return entries;
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // JSON.parse の文には入力の一部が入るので、引き継がない
    throw new DictionaryError("INVALID_JSON", "JSON として読めません");
  }
}

/** start の位置の " で始まる文字列の、閉じる " の位置（正規表現は、大きな文字列でスタックがあふれる） */
function closingQuote(text: string, start: number): number {
  let i = start + 1;
  while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
  return i;
}

/**
 * JSON.parse は同じキーの後の値を黙って使うので、必須や承認が書き換わらないように拒否する。
 * JSON.parse が通った文にだけ使う（文字列の外の「:」は、直前の文字列がキーであることを示す）
 */
function assertUniqueKeys(text: string): void {
  const objects: Set<string>[] = [];
  let last = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") objects.push(new Set());
    else if (text[i] === "}") objects.pop();
    else if (text[i] === '"') {
      const end = closingQuote(text, i);
      last = text.slice(i, end + 1);
      i = end;
    } else if (text[i] === ":") {
      // \u の書き方が違っても同じキーになるように、読んでから比べる
      const key = String(JSON.parse(last));
      const keys = objects[objects.length - 1];
      if (keys.has(key)) throw new DictionaryError("DUPLICATE_KEY", "JSON の1つのオブジェクトに、同じキーが2回あります");
      keys.add(key);
    }
  }
}

function assertSchema(raw: unknown): void {
  const schema = typeof raw === "object" && raw !== null && "schema" in raw ? raw.schema : undefined;
  if (schema !== DICTIONARY_SCHEMA) {
    throw new DictionaryError("UNSUPPORTED_SCHEMA", `対応していないスキーマです（schema は ${DICTIONARY_SCHEMA} だけです）`);
  }
}

/** バージョン付き JSON を読んで検証する */
export function parseDictionary(text: string): Dictionary {
  const json = readJson(text);
  assertUniqueKeys(text);
  // 先の版は形が違うかもしれないので、ほかの項目より前にスキーマを確かめる
  assertSchema(json);
  const { layer, version, approved, entries } = record(json, DICTIONARY_KEYS, "辞書");
  if (layer !== "project-base" && layer !== "role") invalid("layer は project-base か role にしてください");
  if (typeof version !== "string" || !NAME.test(version)) invalid("version は英数字と、その間の - _ . だけにしてください");
  if (typeof approved !== "boolean") invalid("approved は true か false にしてください");
  return { schema: DICTIONARY_SCHEMA, layer, version, approved, entries: parseEntries(entries, layer) };
}

/** 版の一覧を検証して読む。並び順で出るエラーが変わらないように、文字列の順に読む */
function parseVersions(texts: readonly string[], layer: DictionaryLayer): Dictionary[] {
  const versions = [...texts].sort().map(parseDictionary);
  if (versions.some((d) => d.layer !== layer)) {
    throw new DictionaryError("LAYER_MISMATCH", `${layer} の版の一覧に、別の層の辞書があります`);
  }
  const duplicates = repeated(versions.map((d) => d.version));
  if (duplicates.length > 0) {
    throw new DictionaryError("DUPLICATE_VERSION", `${layer} の版が重複しています（${duplicates.join(", ")}）`);
  }
  return versions;
}

/** 固定した版を選ぶ。固定していなければ何も選ばない。固定先がなくても、ほかの版に切り替えない */
function selectPinned(texts: readonly string[], layer: DictionaryLayer, pin: string | undefined): Dictionary | undefined {
  const versions = parseVersions(texts, layer);
  if (pin === undefined) return undefined;
  const found = versions.find((d) => d.version === pin);
  if (!found) throw new DictionaryError("PIN_NOT_FOUND", `固定した ${layer} の版 ${pin} がありません`);
  if (!found.approved) throw new DictionaryError("PIN_NOT_APPROVED", `固定した ${layer} の版 ${pin} は承認されていません`);
  return found;
}

/** Role にできるのは、項目の追加と、任意項目の上書きだけ */
function mergeEntries(base: readonly DictionaryEntry[], role: readonly DictionaryEntry[]): DictionaryEntry[] {
  const merged = new Map(base.map((e) => [idKey(e.id), e]));
  const overridden: string[] = [];
  const lookalikes: string[] = [];
  for (const entry of role) {
    const target = merged.get(idKey(entry.id));
    if (target && target.id !== entry.id) lookalikes.push(entry.id);
    else if (target?.required) overridden.push(entry.id);
    else merged.set(idKey(entry.id), entry);
  }
  if (overridden.length > 0) {
    throw new DictionaryError("REQUIRED_OVERRIDE", `Role は必須項目を上書きできません（${overridden.sort().join(", ")}）`);
  }
  if (lookalikes.length > 0) {
    throw new DictionaryError("DUPLICATE_ID", `大文字小文字だけが違う ID があります（${lookalikes.sort().join(", ")}）`);
  }
  // localeCompare は実行環境のロケールで順序が変わるので使わない
  return [...merged.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** 固定した版の Project Base に、固定した版の Role を重ねる */
export function resolveDictionary(versions: DictionaryVersions, pins: DictionaryPins): ResolvedDictionary {
  const base = selectPinned(versions.base, "project-base", pins.base);
  const role = selectPinned(versions.role ?? [], "role", pins.role);
  // Project Base がないと、Role が必須項目を上書きしていないか確かめられない
  if (role && !base) throw new DictionaryError("ROLE_WITHOUT_BASE", "Role の版を固定するときは、Project Base の版も固定してください");
  return {
    applied: { ...(base && { base: base.version }), ...(role && { role: role.version }) },
    entries: mergeEntries(base?.entries ?? [], role?.entries ?? []),
  };
}
