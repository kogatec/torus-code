import fs from "node:fs";
import path from "node:path";
import { PLUGIN_ROOT } from "../src/core/paths.ts";
import { git, setupProject, write } from "./helpers.ts";

// 攻撃テストの試験用の素材（test/fixtures/attack）を、一時のプロジェクトに写す手助け。
// 見本（攻撃テストの形）は .txt のまま置く。.test.ts にすると npm test が拾うため。写すときに <slug>.test.ts へ変える。

export const FIXTURES = path.join(PLUGIN_ROOT, "test", "fixtures", "attack");

export type Variant = "vulnerable" | "fixed";

/** 一時のプロジェクトを作り、フィクスチャの src/ を写す。fixed なら X.fixed.ts を X.ts として写す */
export function setupAttackProject(name: string, variant: Variant = "vulnerable"): string {
  const { root } = setupProject();
  applyVariant(root, name, variant);
  return root;
}

/** 写してあるコードを、直した版（fixed）か穴あり（vulnerable）に差し替える */
export function applyVariant(root: string, name: string, variant: Variant): void {
  const src = path.join(FIXTURES, name, "src");
  for (const rel of fs.readdirSync(src, { recursive: true, encoding: "utf8" })) {
    const abs = path.join(src, rel);
    if (!fs.statSync(abs).isFile() || rel.endsWith(".fixed.ts")) continue;
    const fixedRel = rel.replace(/\.ts$/, ".fixed.ts");
    const useFixed = variant === "fixed" && fs.existsSync(path.join(src, fixedRel));
    const content = fs.readFileSync(useFixed ? path.join(src, fixedRel) : abs, "utf8");
    write(root, path.join("src", rel), content);
  }
}

/** 攻撃テストの見本を、登録の置き場所（.torus/attacks/tests/）へ <slug>.test.ts の名前で写す。写した絶対パスを返す */
export function stageAttack(root: string, name: string, slug: string): string {
  return stageFrom(root, path.join(FIXTURES, name, "attacks", "attack.txt"), slug);
}

/** samples/ の見本（壊れた見本・禁止事項の見本）を写す */
export function stageSample(root: string, sample: string, slug: string): string {
  return stageFrom(root, path.join(FIXTURES, "samples", `${sample}.txt`), slug);
}

function stageFrom(root: string, from: string, slug: string): string {
  const dest = path.join(root, ".torus", "attacks", "tests", `${slug}.test.ts`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(from, dest);
  return dest;
}

/** 一時のプロジェクトを git の初期化して、今の中身を1回コミットする（変更の材料を作るため） */
export function gitInit(root: string): void {
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
}

/** 登録簿の1件（試験で見る項目だけ。ほかの項目は持っていてよい） */
export interface RegistryEntry {
  id: string;
  status: string;
  rounds: number;
  regressed: boolean;
  waived: unknown;
  lastRun: unknown;
  [key: string]: unknown;
}

export interface Registry {
  version: number;
  nextId: number;
  attacks: RegistryEntry[];
}

/** 登録簿（.torus/attacks/registry.json）を読む */
export function readRegistry(root: string): Registry {
  return JSON.parse(fs.readFileSync(path.join(root, ".torus", "attacks", "registry.json"), "utf8")) as Registry;
}

/** 登録簿を直接書く（フックの試験で、状態だけを用意するため） */
export function writeRegistry(root: string, attacks: Record<string, unknown>[]): void {
  const registry = { version: 1, nextId: attacks.length + 1, attacks };
  write(root, ".torus/attacks/registry.json", JSON.stringify(registry, null, 2) + "\n");
}

/** プロファイルの attackMode を書き足す（トップレベルの1行。既存の内容はそのまま） */
export function setAttackMode(root: string, mode: "auto" | "enabled" | "off"): void {
  fs.appendFileSync(path.join(root, ".torus", "profile.yaml"), `attackMode: ${mode}\n`);
}

/** プロファイルの attackEvery（攻撃役を頼むまでの作業の回数）を書き足す */
export function setAttackEvery(root: string, every: number): void {
  fs.appendFileSync(path.join(root, ".torus", "profile.yaml"), `attackEvery: ${every}\n`);
}
