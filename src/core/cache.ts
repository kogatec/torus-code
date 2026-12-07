import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeOwnFile } from "./paths.ts";

/**
 * キャッシュ（.torus/cache の compiled.json と ast-grep の設定）を、手元の torus が作ったものだけ使うための鍵と印。
 * 鍵は利用者ごとにホームの ~/.torus-code に置き、リポジトリには置かない。リポジトリの中身（PR など）だけでは
 * 正しい印も、ast-grep の設定のフォルダ名も作れないので、持ち込まれたキャッシュは使われない
 */
const KEY_BYTES = 32;
/** keyedName の長さ（resolve.ts の inputsHash と同じ 16 桁） */
const NAME_LENGTH = 16;

function readKey(file: string): Buffer | null {
  try {
    const key = Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
    return key.length === KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

/** 鍵を読む。なければ作る。作れない（ホームに書けないなど）ときは null（キャッシュを信用せず、毎回作り直す） */
export function loadCacheKey(home: string): Buffer | null {
  const file = path.join(home, ".torus-code", "cache-key");
  const existing = readKey(file);
  if (existing !== null) return existing;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 書きかけの鍵を読まれないよう、別の名前に書いてから置き換える（ほかの利用者には読ませない）
    const staging = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(staging, crypto.randomBytes(KEY_BYTES).toString("hex"), { mode: 0o600 });
    fs.renameSync(staging, file);
  } catch {
    return null;
  }
  return readKey(file);
}

function sign(key: Buffer, text: string): string {
  return crypto.createHmac("sha256", key).update(text).digest("hex");
}

function sha256(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** 名前の並べ方（ロケールに左右されない、文字コードの順） */
function byName(a: fs.Dirent, b: fs.Dirent): number {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

/**
 * フォルダの中身のハッシュ（中のすべてのファイルの相対パスと中身）。名前の順にたどるので、同じ中身なら同じ値になる。
 * ファイルでもフォルダでもないもの（シンボリックリンクなど）は、先をたどらずに名前と種類だけを入れる。
 * 名前は JSON の文字列にして入れ、改行などを含む名前で別の並びと同じ値を作らせない。フォルダを読めなければ例外
 */
export function digestFolder(dir: string): string {
  const hash = crypto.createHash("sha256");
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort(byName)) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        hash.update(`dir ${JSON.stringify(child)}\n`);
        walk(child);
      } else if (entry.isFile()) {
        hash.update(`file ${JSON.stringify(child)} ${sha256(fs.readFileSync(path.join(dir, child)))}\n`);
      } else {
        hash.update(`other ${JSON.stringify(child)}\n`);
      }
    }
  };
  walk("");
  return hash.digest("hex");
}

/** 鍵があれば、鍵で印を付けた短い名前にする（リポジトリの中身だけでは同じ名前を作れない）。なければそのまま */
export function keyedName(value: string, key: Buffer | null): string {
  return key === null ? value : sign(key, value).slice(0, NAME_LENGTH);
}

/**
 * text をキャッシュのファイルに書き、鍵があれば印（<file>.sig）も書く。鍵がなければ古い印を消す。
 * 同じ名前のフォルダがあれば消してから置く（持ち込まれた・壊れたキャッシュで、書き込みが毎回失敗しないように）
 */
export function writeSignedFile(file: string, text: string, key: Buffer | null): void {
  writeOwnFile(file, text);
  if (key === null) fs.rmSync(`${file}.sig`, { recursive: true, force: true });
  else writeOwnFile(`${file}.sig`, sign(key, text));
}

/** 印が合っているときだけ中身を返す。印がない・合わない（持ち込まれた・書き換えられた）・読めないときは null */
export function readSignedFile(file: string, key: Buffer): string | null {
  try {
    const text = fs.readFileSync(file, "utf8");
    const given = Buffer.from(fs.readFileSync(`${file}.sig`, "utf8").trim(), "hex");
    const expected = Buffer.from(sign(key, text), "hex");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? text : null;
  } catch {
    return null;
  }
}
