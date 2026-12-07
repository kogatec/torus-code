import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { astGrepBin } from "../src/core/checker.ts";
import { copyPack, listPacks, loadPack } from "../src/core/packs.ts";
import { BUNDLED_PACKS_DIR, LANGUAGE_BY_EXT } from "../src/core/paths.ts";
import { tmpDir } from "./helpers.ts";

const packs = listPacks(BUNDLED_PACKS_DIR);

test("同梱パックがすべて読める", () => {
  assert.deepEqual(
    packs.map((p) => p.id),
    ["maintainable", "security-resilience", "simple-readable"],
  );
  for (const p of packs) {
    assert.ok(p.principles.length > 0, p.id);
    assert.ok(p.rules.length > 0, p.id);
    assert.ok(p.name && p.description, p.id);
  }
});

test("パックの YAML の一覧はすべて文字列（「: 」を含む文を引用符で囲み忘れると、マップになり [object Object] と表示される）", () => {
  const LIST_KEYS = ["values", "suited_for", "tradeoffs", "exclude_paths", "principles", "not_when"];
  for (const p of packs) {
    const files = ["pack.yaml", ...p.principles.map((x) => `principles/${x.id}.yaml`)];
    for (const rel of files) {
      const raw = YAML.parse(fs.readFileSync(path.join(p.dir, rel), "utf8"));
      const lists = [...LIST_KEYS.map((k) => [k, raw[k]] as const), ["checks.static", raw.checks?.static] as const];
      for (const [key, list] of lists) {
        for (const item of Array.isArray(list) ? list : []) {
          assert.equal(typeof item, "string", `${p.id}/${rel} の ${key}：${JSON.stringify(item)}`);
        }
      }
    }
  }
});

test("原則 ID とルール ID が重複しない", () => {
  const principleIds = packs.flatMap((p) => p.principles.map((x) => x.id));
  assert.equal(new Set(principleIds).size, principleIds.length, "原則 ID が重複");
  const ruleIds = packs.flatMap((p) => p.rules.map((r) => r.id));
  assert.equal(new Set(ruleIds).size, ruleIds.length, "ルール ID が重複");
});

test("ルールは同じパックの原則に結びつき、原則の static はルールを参照できる", () => {
  for (const p of packs) {
    const own = new Set(p.principles.map((x) => x.id));
    const ruleIds = new Set(p.rules.map((r) => r.id));
    for (const r of p.rules) assert.ok(own.has(r.principle), `${p.id}: ${r.id} の原則 ${r.principle} がパックにない`);
    for (const x of p.principles) {
      for (const id of x.checks.static ?? []) assert.ok(ruleIds.has(id), `${x.id} の ${id}`);
    }
  }
});

/** 原則に書く言語名 → ルールの language（JavaScript は TypeScript のルールで検査する） */
const RULE_LANGUAGE: Record<string, string> = {
  typescript: "TypeScript",
  javascript: "TypeScript",
  python: "Python",
  rust: "Rust",
  go: "Go",
  java: "Java",
};

test("pack.yaml の languages は検査できる言語と一致し、どの言語にもルールがある", () => {
  const supported = [...new Set(Object.values(LANGUAGE_BY_EXT))].sort();
  assert.deepEqual(Object.keys(RULE_LANGUAGE).sort(), supported);
  for (const p of packs) {
    const declared = YAML.parse(fs.readFileSync(path.join(p.dir, "pack.yaml"), "utf8")).languages;
    assert.deepEqual([...declared].sort(), supported, `${p.id} の languages`);
    const ruleLanguages = new Set(p.rules.map((r) => r.language));
    for (const lang of supported) assert.ok(ruleLanguages.has(RULE_LANGUAGE[lang]), `${p.id}：${lang} のルールがない`);
    for (const lang of ruleLanguages) assert.ok(Object.values(RULE_LANGUAGE).includes(lang), `${p.id}：${lang}`);
  }
});

test("原則の applies_when.languages には、検査できる言語だけを書く", () => {
  const supported = new Set<string>(Object.values(LANGUAGE_BY_EXT));
  for (const p of packs) {
    for (const x of p.principles) {
      for (const lang of x.applies_when?.languages ?? []) assert.ok(supported.has(lang), `${x.id}：${lang}`);
    }
  }
});

test("静的検査を持つ必須の原則は、どの言語にもルールがある（危険がない言語は理由を書いて除く）", () => {
  // Rust・Go でよく使うデシリアライズ（serde・encoding/json など）は、読み込んだデータでコードを実行しない
  const NOT_APPLICABLE: Record<string, string[]> = { "SEC-DESER-009": ["Rust", "Go"] };
  const languages = [...new Set(Object.values(RULE_LANGUAGE))];
  for (const p of packs) {
    for (const x of p.principles.filter((x) => x.level === "mandatory" && (x.checks.static ?? []).length > 0)) {
      const covered = new Set(p.rules.filter((r) => r.principle === x.id).map((r) => r.language));
      assert.deepEqual(
        languages.filter((l) => !covered.has(l)),
        NOT_APPLICABLE[x.id] ?? [],
        x.id,
      );
    }
  }
});

/** 同梱パックを一時ディレクトリに複製する（中身を書き換えて、読み込みの失敗を確かめるため） */
function copyOfPack(id: string): string {
  const dir = path.join(tmpDir(), id);
  copyPack(path.join(BUNDLED_PACKS_DIR, id), dir);
  return dir;
}

test("1つのパックの中でルール ID が重複すると、読み込みエラーにする", () => {
  const dir = copyOfPack("maintainable");
  const rule = YAML.stringify({
    id: "zz-duplicate",
    language: "TypeScript",
    message: "x",
    metadata: { principle: "MNT-TEST-003" },
    rule: { pattern: "NEVER_MATCHES()" },
  });
  fs.writeFileSync(path.join(dir, "rules", "ZZ-duplicate.yml"), `${rule}---\n${rule}`);
  assert.throws(() => loadPack(dir), /ルール ID zz-duplicate がパックの中で重複しています/);
});

test("pack.yaml の principles に / や .. を含む ID があると、principles/ の外のファイルを読まない", () => {
  const dir = copyOfPack("maintainable");
  const meta = YAML.parse(fs.readFileSync(path.join(dir, "pack.yaml"), "utf8"));
  meta.principles.push("../outside");
  fs.writeFileSync(path.join(dir, "pack.yaml"), YAML.stringify(meta));
  // principles/../outside.yaml はパックの直下。読めてしまうと、principles/ の外のファイルが原則として使われる
  fs.writeFileSync(path.join(dir, "outside.yaml"), YAML.stringify({ id: "../outside", level: "advisory", checks: {} }));
  assert.throws(() => loadPack(dir), /原則 ID \.\.\/outside は使えません/);
});

/** 複製したパックに、ルールのファイルを1つ足す（ドキュメントは --- でつなぐ） */
function addRules(dir: string, docs: Record<string, unknown>[]): void {
  const base = { language: "TypeScript", message: "x", metadata: { principle: "MNT-TEST-003" }, rule: { pattern: "NEVER_MATCHES()" } };
  fs.writeFileSync(path.join(dir, "rules", "ZZ-added.yml"), docs.map((d) => YAML.stringify({ ...base, ...d })).join("---\n"));
}

test("ルール ID は英数字を - _ . でつないだ形なら使える（大文字も可。前の版で使えた ID を読めなくしない）", () => {
  const dir = copyOfPack("maintainable");
  addRules(dir, [{ id: "my_rule" }, { id: "noConsole" }, { id: "my.rule" }]);
  const ids = loadPack(dir).rules.map((r) => r.id);
  for (const id of ["my_rule", "noConsole", "my.rule"]) assert.ok(ids.includes(id), id);
});

test("大文字小文字だけが違うルール ID は、パックの中で重複とみなす（キャッシュで同じファイルになるため）", () => {
  const dir = copyOfPack("maintainable");
  addRules(dir, [{ id: "Zz-Case" }, { id: "zz-case" }]);
  assert.throws(() => loadPack(dir), /ルール ID zz-case がパックの中で重複しています（Zz-Case と大文字小文字だけが違います）/);
});

test("language がないルールは、ないと分かるエラーにする", () => {
  const dir = copyOfPack("maintainable");
  addRules(dir, [{ id: "zz-no-language", language: undefined }]);
  assert.throws(() => loadPack(dir), /zz-no-language に language がありません/);
});

test("パックのファイルやフォルダがシンボリックリンクなら読まず、リンク先の中身をエラー文に出さない", () => {
  const outsideFile = path.join(tmpDir(), "credentials");
  fs.writeFileSync(outsideFile, "[default]\naws_secret_access_key = FAKE_SECRET_FOR_TEST\n");
  const linkedFile = copyOfPack("maintainable");
  fs.symlinkSync(outsideFile, path.join(linkedFile, "rules", "ZZ-link.yml"));
  const linkedDir = copyOfPack("maintainable");
  fs.rmSync(path.join(linkedDir, "rules"), { recursive: true });
  fs.symlinkSync(path.dirname(outsideFile), path.join(linkedDir, "rules"));
  for (const dir of [linkedFile, linkedDir]) {
    let message = "";
    try {
      loadPack(dir);
    } catch (err) {
      message = (err as Error).message;
    }
    assert.match(message, /シンボリックリンクは読みません/);
    assert.doesNotMatch(message, /FAKE_SECRET_FOR_TEST/);
  }
});

for (const pack of packs) {
  test(`${pack.id}：ast-grep test --skip-snapshot-tests が通る`, () => {
    const r = spawnSync(astGrepBin(), ["test", "--skip-snapshot-tests"], {
      cwd: path.join(BUNDLED_PACKS_DIR, pack.id),
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
}
