import assert from "node:assert/strict";
import { test } from "node:test";
import { detectAreas } from "../src/core/attack/areas.ts";
import { CLEAN_CODE, SQL_VIOLATION, git, tmpDir, write } from "./helpers.ts";

function categories(hits: { category: string }[]): string[] {
  return [...new Set(hits.map((h) => h.category))].sort();
}

test("パスで当たる：payment・auth・external_api・db_write・crypto", () => {
  const root = tmpDir();
  const files = ["src/payment/charge.ts", "src/auth/login.ts", "src/webhooks/stripe.ts", "src/db/users.ts", "src/crypto/sign.ts"];
  for (const f of files) write(root, f, "export const x = 1;\n");
  const hits = detectAreas(root, null, files);
  assert.deepEqual(categories(hits), ["auth", "crypto", "db_write", "external_api", "payment"]);
  assert.ok(hits.every((h) => h.via === "path"));
});

test("git でないとき、行は新規ファイルだけ見る", () => {
  const root = tmpDir();
  write(root, "src/a.ts", "export function f(db: Db) { return db.users.update({ id: 1 }); }\n");
  write(root, "src/b.ts", "export function f(db: Db) { return db.users.update({ id: 1 }); }\n");
  const hits = detectAreas(root, null, ["src/a.ts", "src/b.ts"], { newFiles: new Set(["src/a.ts"]) });
  assert.deepEqual(hits.map((h) => [h.file, h.category, h.via]), [["src/a.ts", "db_write", "line"]]);
  assert.equal(hits[0].line, 1);
});

test("git では追加された行だけを見る（既存の行は対象外）", () => {
  const root = tmpDir();
  git(root, "init", "-q");
  write(root, "src/svc.ts", "export function a() { return fetch('x'); }\nexport const z = 1;\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  write(root, "src/svc.ts", "export function a() { return fetch('x'); }\nexport const z = 1;\nexport const ok = stripe.paymentIntents.create({});\n");
  const hits = detectAreas(root, "HEAD", ["src/svc.ts"]);
  // 同じ行が複数のカテゴリに当たることがある（.create( は db_write にも当たる）
  assert.deepEqual(hits.map((h) => [h.category, h.line]), [["payment", 3], ["db_write", 3]]);
  // 未追跡の新規ファイルは全行
  write(root, "src/new.ts", "export const r = jwt.verify(t, k);\n");
  assert.deepEqual(categories(detectAreas(root, "HEAD", ["src/new.ts"])), ["auth", "crypto"]);
});

test("既存の試験の素材はどのカテゴリにも当たらない", () => {
  const root = tmpDir();
  write(root, "src/repo.ts", SQL_VIOLATION);
  write(root, "src/ok.ts", CLEAN_CODE);
  write(root, "src/big.ts", Array.from({ length: 130 }, (_, i) => `export const c${i} = ${i};`).join("\n") + "\n");
  assert.deepEqual(detectAreas(root, null, ["src/repo.ts", "src/ok.ts", "src/big.ts"], { newFiles: new Set(["src/repo.ts", "src/ok.ts", "src/big.ts"]) }), []);
});

test("上限：ファイル数と大きさを超えた分は当たらなかった扱い", () => {
  const root = tmpDir();
  write(root, "src/payment/a.ts", "x\n");
  write(root, "src/payment/b.ts", "x\n");
  assert.equal(detectAreas(root, null, ["src/payment/a.ts", "src/payment/b.ts"], { maxFiles: 1 }).length, 1);
  write(root, "src/big.ts", `// ${"a".repeat(210 * 1024)}\nconst r = jwt.verify(t, k);\n`);
  assert.deepEqual(detectAreas(root, null, ["src/big.ts"], { newFiles: new Set(["src/big.ts"]) }), []);
});

test("payment の行は、変数名だけの行には当たらない", () => {
  const root = tmpDir();
  write(root, "src/m.ts", "amount,\nconst total = amount + fee;\n");
  const hits = detectAreas(root, null, ["src/m.ts"], { newFiles: new Set(["src/m.ts"]) });
  assert.deepEqual(hits.map((h) => h.line), [2]);
});


test("ハッシュの update・Set の add・Object.create は DB の書き込みとみなさない。ORM の update と Python の session.add はみなす", () => {
  const root = tmpDir();
  write(root, "src/digest.ts", [
    'const h = crypto.createHash("sha256").update(text).digest("hex");',
    "hash.update(chunk);",
    "seen.add(id);",
    "const empty = Object.create(null);",
  ].join("\n") + "\n");
  write(root, "src/users.ts", "export function save(db: Db, id: string) { return db.user.update({ where: { id } }); }\n");
  write(root, "app/store.py", "def save(session, user):\n    session.add(user)\n");
  const files = ["src/digest.ts", "src/users.ts", "app/store.py"];
  const hits = detectAreas(root, null, files, { newFiles: new Set(files) });
  assert.deepEqual(hits.filter((h) => h.file === "src/digest.ts").map((h) => h.category), [], "ハッシュや Set を DB の書き込みとみなした");
  assert.deepEqual(categories(hits.filter((h) => h.file === "src/users.ts")), ["db_write"]);
  assert.deepEqual(categories(hits.filter((h) => h.file === "app/store.py")), ["db_write"]);
});
