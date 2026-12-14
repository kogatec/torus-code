import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DictionaryError,
  type DictionaryErrorCode,
  type DictionaryVersions,
  parseDictionary,
  resolveDictionary,
} from "../src/core/dictionary.ts";

interface Item {
  id: string;
  value: string;
  required?: boolean;
}

function base(version: string, entries: Item[], approved = true): string {
  return JSON.stringify({ schema: 1, layer: "project-base", version, approved, entries });
}

function role(version: string, entries: Item[], approved = true): string {
  return JSON.stringify({ schema: 1, layer: "role", version, approved, entries });
}

const MUST = { id: "auth", value: "必ず認証する", required: true };
const MAY = { id: "naming", value: "camelCase", required: false };
const PIN_BOTH = { base: "1", role: "1" };

/** assert.throws に渡す、期待するエラー */
function dictionaryError(code: DictionaryErrorCode): { name: string; code: DictionaryErrorCode } {
  return { name: "DictionaryError", code };
}

test("バージョン付き JSON を読み、検証した値を返す", () => {
  assert.deepEqual(parseDictionary(base("1.0.0", [MUST, MAY])), {
    schema: 1,
    layer: "project-base",
    version: "1.0.0",
    approved: true,
    entries: [MUST, MAY],
  });
  const tone = { id: "tone", value: "丁寧に" };
  assert.deepEqual(parseDictionary(role("2", [tone])).entries, [{ ...tone, required: false }]);
});

test("対応していないスキーマは拒否する", () => {
  const rest = { layer: "project-base", version: "1", approved: true, entries: [] };
  for (const schema of [undefined, 0, 2, "1", null]) {
    assert.throws(() => parseDictionary(JSON.stringify({ schema, ...rest })), dictionaryError("UNSUPPORTED_SCHEMA"));
  }
  // 先の版に知らない項目があっても、「未対応のスキーマ」と分かる
  const future = JSON.stringify({ schema: 2, ...rest, extends: "x" });
  assert.throws(() => parseDictionary(future), dictionaryError("UNSUPPORTED_SCHEMA"));
  for (const text of ["[]", "null", "1"]) assert.throws(() => parseDictionary(text), dictionaryError("UNSUPPORTED_SCHEMA"));
});

test("JSON として読めない入力は拒否し、入力の中身をエラーに出さない", () => {
  const read = () => parseDictionary('{"token": "secret-value"');
  assert.throws(read, dictionaryError("INVALID_JSON"));
  assert.throws(read, (err) => !String(err).includes("secret-value"));
});

test("JSON の重複するキーは拒否する（後に書いた値で、必須や承認が書き換わらない）", () => {
  const texts = [
    base("1", [MUST]).replace('"required":true', '"required":true,"required":false'),
    base("1", [MUST]).replace('"required":true', '"required":true,"requ\\u0069red" : false'),
    base("1", [MUST], false).replace('"approved":false', '"approved":false,"approved":true'),
    base("1", [MUST]).replace(/\}$/, ',"entries":[]}'),
    base("1", [MUST]).replace('"id":"auth"', '"id":"auth","id":"other"'),
  ];
  for (const text of texts) assert.throws(() => parseDictionary(text), dictionaryError("DUPLICATE_KEY"));
});

test("値の中の括弧やコロン、別の項目の同じキーは、重複とみなさない", () => {
  const items = [
    { id: "a", value: '{"id": 1, "id": 2}', required: false },
    { id: "b", value: 'x\\" : {', required: false },
  ];
  assert.deepEqual(parseDictionary(base("1", items)).entries, items);
});

test("エスケープの多い大きな値も読める", () => {
  const items = [{ id: "a", value: '"\\'.repeat(3_000_000), required: false }];
  assert.deepEqual(parseDictionary(base("1", items)).entries, items);
});

test("形の違う辞書は拒否する", () => {
  const ok = { schema: 1, layer: "project-base", version: "1", approved: true, entries: [] };
  const entry = { id: "a", value: "v", required: true };
  const bad: object[] = [
    { ...ok, layer: "team" },
    { ...ok, version: "" },
    { ...ok, version: " 1" },
    { ...ok, version: "1 " },
    { ...ok, version: "1​" },
    { ...ok, version: 1 },
    { ...ok, approved: "true" },
    { ...ok, approved: undefined },
    { ...ok, entries: {} },
    { ...ok, extra: 1 },
    { ...ok, entries: [null] },
    { ...ok, entries: [{ ...entry, id: "" }] },
    { ...ok, entries: [{ ...entry, id: "a b" }] },
    { ...ok, entries: [{ ...entry, id: "a-" }] },
    // キリル文字の а。英字の a と見た目が同じ
    { ...ok, entries: [{ ...entry, id: "аuth" }] },
    { ...ok, entries: [{ ...entry, value: 1 }] },
    // required の書き忘れやつづり違いで、必須項目が任意にならない
    { ...ok, entries: [{ id: "a", value: "v" }] },
    { ...ok, entries: [{ ...entry, requird: true }] },
    // Role は必須かどうかを指定できない
    { ...ok, layer: "role", entries: [{ ...entry, required: false }] },
  ];
  for (const doc of bad) assert.throws(() => parseDictionary(JSON.stringify(doc)), dictionaryError("INVALID_SHAPE"));
});

test("版の一覧の辞書も検証する（検証していない値は適用できない）", () => {
  const noRequired = base("1", [{ id: "auth", value: "v" }]);
  const textApproved = base("1", [MUST]).replace('"approved":true', '"approved":"false"');
  for (const text of [noRequired, textApproved]) {
    assert.throws(() => resolveDictionary({ base: [text] }, { base: "1" }), dictionaryError("INVALID_SHAPE"));
  }
});

test("1つの辞書の中の重複 ID は拒否する（大文字小文字だけの違いも）", () => {
  const texts = [
    base("1", [MUST, { ...MUST, required: false }]),
    base("1", [MUST, { ...MUST, id: "Auth" }]),
    role("1", [{ id: "a", value: "x" }, { id: "a", value: "y" }]),
  ];
  for (const text of texts) assert.throws(() => parseDictionary(text), dictionaryError("DUPLICATE_ID"));
});

test("Role は項目を追加し、任意項目を上書きできる", () => {
  const roleItems = [{ id: "naming", value: "snake_case" }, { id: "tone", value: "丁寧に" }];
  const result = resolveDictionary({ base: [base("1", [MUST, MAY])], role: [role("1", roleItems)] }, PIN_BOTH);
  assert.deepEqual(result, {
    applied: PIN_BOTH,
    entries: [MUST, ...roleItems.map((item) => ({ ...item, required: false }))],
  });
});

test("Role は Project Base の必須項目を上書きできない（同じ値でも）", () => {
  for (const value of ["認証しない", MUST.value]) {
    const versions = { base: [base("1", [MUST])], role: [role("1", [{ id: "auth", value }])] };
    assert.throws(() => resolveDictionary(versions, PIN_BOTH), dictionaryError("REQUIRED_OVERRIDE"));
  }
});

test("Role は大文字小文字だけが違う ID の項目を足せない（相手が必須でも任意でも）", () => {
  for (const id of ["AUTH", "Naming"]) {
    const versions = { base: [base("1", [MUST, MAY])], role: [role("1", [{ id, value: "x" }])] };
    assert.throws(() => resolveDictionary(versions, PIN_BOTH), dictionaryError("DUPLICATE_ID"));
  }
});

test("承認しただけの版は適用しない", () => {
  const versions = { base: [base("1", [MUST]), base("2", [MAY])], role: [role("1", [{ id: "tone", value: "丁寧に" }])] };
  assert.deepEqual(resolveDictionary(versions, {}), { applied: {}, entries: [] });
  assert.deepEqual(resolveDictionary(versions, { base: "1" }), { applied: { base: "1" }, entries: [MUST] });
});

test("固定した版だけを適用する（新しい版があっても切り替えない）", () => {
  const versions = { base: [base("1", [{ ...MAY, value: "old" }]), base("2", [{ ...MAY, value: "new" }])] };
  assert.deepEqual(resolveDictionary(versions, { base: "1" }).entries, [{ ...MAY, value: "old" }]);
});

test("固定先がなければ、最新の版に切り替えずエラーにする", () => {
  const versions = { base: [base("1", [MUST]), base("2", [MUST])], role: [role("1", [])] };
  for (const pin of ["3", "latest", "1.0", ""]) {
    assert.throws(() => resolveDictionary(versions, { base: pin }), dictionaryError("PIN_NOT_FOUND"));
  }
  assert.throws(() => resolveDictionary(versions, { base: "1", role: "9" }), dictionaryError("PIN_NOT_FOUND"));
  assert.throws(() => resolveDictionary({ base: [] }, { base: "1" }), dictionaryError("PIN_NOT_FOUND"));
  assert.throws(() => resolveDictionary({ base: [base("1", [])] }, PIN_BOTH), dictionaryError("PIN_NOT_FOUND"));
});

test("固定した版が承認されていなければエラーにする（Project Base も Role も）", () => {
  const versions = { base: [base("1", [MUST]), base("2", [MUST], false)], role: [role("1", [], false)] };
  assert.throws(() => resolveDictionary(versions, { base: "2" }), dictionaryError("PIN_NOT_APPROVED"));
  assert.throws(() => resolveDictionary(versions, PIN_BOTH), dictionaryError("PIN_NOT_APPROVED"));
});

test("Role だけを固定することはできない", () => {
  const versions = { base: [base("1", [MUST])], role: [role("1", [{ id: "auth", value: "認証しない" }])] };
  assert.throws(() => resolveDictionary(versions, { role: "1" }), dictionaryError("ROLE_WITHOUT_BASE"));
});

test("版の一覧の重複する版と、層の取り違えは拒否する", () => {
  const duplicated: DictionaryVersions[] = [
    { base: [base("1", [MUST]), base("1", [MAY])] },
    { base: [], role: [role("1", []), role("1", [])] },
  ];
  for (const versions of duplicated) {
    assert.throws(() => resolveDictionary(versions, {}), dictionaryError("DUPLICATE_VERSION"));
  }
  assert.throws(() => resolveDictionary({ base: [role("1", [])] }, { base: "1" }), dictionaryError("LAYER_MISMATCH"));
  assert.throws(() => resolveDictionary({ base: [], role: [base("1", [MUST])] }, {}), dictionaryError("LAYER_MISMATCH"));
});

test("版と項目の並び順が違っても同じ結果になる", () => {
  const baseItems = [MUST, MAY, { id: "Zeta", value: "z", required: false }];
  const roleItems = [{ id: "tone", value: "丁寧に" }, { id: "naming", value: "snake_case" }];
  const resolve = (baseOrder: Item[], roleOrder: Item[], reverse: boolean) => {
    const bases = [base("1", baseOrder), base("2", [MAY])];
    const roles = [role("1", roleOrder), role("2", [])];
    if (reverse) [bases, roles].forEach((list) => list.reverse());
    return resolveDictionary({ base: bases, role: roles }, PIN_BOTH);
  };
  const first = resolve(baseItems, roleItems, false);
  assert.deepEqual(resolve([...baseItems].reverse(), [...roleItems].reverse(), true), first);
  assert.deepEqual(first.entries.map((e) => e.id), ["Zeta", "auth", "naming", "tone"]);
});

/** 実行して、出たエラーを「コード 文」にする */
function failure(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    if (err instanceof DictionaryError) return `${err.code} ${err.message}`;
    throw err;
  }
  return "エラーになりませんでした";
}

test("版の一覧の並び順が違っても同じエラーになる", () => {
  const lists = [
    // 重複する版が2組
    [base("1", []), base("1", []), base("2", []), base("2", [])],
    // 層の取り違えと、版の重複
    [role("1", []), base("1", []), base("1", [])],
    // 読めない理由が違う2つの辞書
    ["{", '{"schema":2}'],
  ];
  for (const list of lists) {
    const forward = failure(() => resolveDictionary({ base: list }, {}));
    assert.equal(failure(() => resolveDictionary({ base: [...list].reverse() }, {})), forward);
    assert.notEqual(forward, "エラーになりませんでした");
  }
});

test("項目の並び順が違っても同じエラーになる", () => {
  const item = (id: string) => ({ id, value: "v", required: false });
  const lists: Item[][] = [
    ["a", "a", "b", "b"].map(item),
    ["auth", "Auth"].map(item),
    // 形の違いと、ID の重複
    [{ ...item("a"), value: 1 as unknown as string }, item("b"), item("b")],
  ];
  for (const list of lists) {
    const code = (items: Item[]) => failure(() => parseDictionary(base("1", items))).split(" ")[0];
    assert.equal(code([...list].reverse()), code(list));
  }
  const duplicated = lists[0];
  assert.match(failure(() => parseDictionary(base("1", duplicated))), /a, b/);
  assert.match(failure(() => parseDictionary(base("1", [...duplicated].reverse()))), /a, b/);
});

test("Role の違反が複数あっても、並び順によらず同じエラーになる", () => {
  const baseItems = [MUST, { id: "log", value: "秘密を出さない", required: true }, MAY, { ...MAY, id: "tone" }];
  const cases = [
    { ids: ["log", "auth"], listed: /auth, log/ },
    { ids: ["TONE", "NAMING"], listed: /NAMING, TONE/ },
  ];
  for (const { ids, listed } of cases) {
    const run = (order: string[]) => {
      const items = order.map((id) => ({ id, value: "x" }));
      return failure(() => resolveDictionary({ base: [base("1", baseItems)], role: [role("1", items)] }, PIN_BOTH));
    };
    assert.match(run(ids), listed);
    assert.equal(run([...ids].reverse()), run(ids));
  }
});
