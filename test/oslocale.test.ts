import "./helpers.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { firstAppleLanguage, readOsLocale, type OsLocaleDeps } from "../src/core/oslocale.ts";
import { runCli, tmpDir } from "./helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** 時刻に頼らないよう、決まった時刻を渡す */
const NOW = Date.UTC(2026, 11, 4);
const LANGUAGES_JA = '(\n    "ja-JP",\n    "en-JP",\n    ja,\n    en\n)\n';
const LANGUAGES_EN = "(\n    en\n)\n";
const ASK_LANGUAGES = "read -g AppleLanguages";
const ASK_LOCALE = "read -g AppleLocale";

/** defaults の応答を決めておき、聞かれた中身を記録する */
function fakeRun(answers: Record<string, string>): { run: OsLocaleDeps["run"]; calls: string[] } {
  const calls: string[] = [];
  const run = (_file: string, args: string[]): string | null => {
    const asked = args.join(" ");
    calls.push(asked);
    return answers[asked] ?? null;
  };
  return { run, calls };
}

function onMac(home: string, answers: Record<string, string>, now = NOW): { deps: Partial<OsLocaleDeps>; calls: string[] } {
  const { run, calls } = fakeRun(answers);
  return { deps: { platform: "darwin", home, now, run, intl: () => "en-US" }, calls };
}

test("firstAppleLanguage：defaults の出力から一番上の言語を取り出す", () => {
  assert.equal(firstAppleLanguage(LANGUAGES_JA), "ja-JP");
  assert.equal(firstAppleLanguage(LANGUAGES_EN), "en");
  assert.equal(firstAppleLanguage('(\n    "zh-Hans-CN"\n)\n'), "zh-Hans-CN");
  assert.equal(firstAppleLanguage("(\n)\n"), null);
  assert.equal(firstAppleLanguage(""), null);
  assert.equal(firstAppleLanguage(null), null);
});

test("macOS：言語と地域の一番上を読み、なければ AppleLocale、それもなければ Intl を使う", () => {
  assert.equal(readOsLocale(onMac(tmpDir(), { [ASK_LANGUAGES]: LANGUAGES_JA }).deps), "ja-JP");
  assert.equal(readOsLocale(onMac(tmpDir(), { [ASK_LOCALE]: "ja_JP\n" }).deps), "ja_JP");
  assert.equal(readOsLocale(onMac(tmpDir(), {}).deps), "en-US");
});

test("macOS 以外は Intl のロケールを使い、defaults は呼ばない", () => {
  const { run, calls } = fakeRun({ [ASK_LANGUAGES]: LANGUAGES_EN });
  assert.equal(readOsLocale({ platform: "win32", home: tmpDir(), now: NOW, run, intl: () => "ja-JP" }), "ja-JP");
  assert.equal(readOsLocale({ platform: "linux", home: tmpDir(), now: NOW, run, intl: () => "en-US" }), "en-US");
  assert.deepEqual(calls, []);
});

test("読んだ言語は1日覚えておき、そのあいだは OS に聞かない。1日を過ぎたら読み直す", () => {
  const home = tmpDir();
  const first = onMac(home, { [ASK_LANGUAGES]: LANGUAGES_JA });
  assert.equal(readOsLocale(first.deps), "ja-JP");
  assert.deepEqual(first.calls, [ASK_LANGUAGES]);
  assert.ok(fs.existsSync(path.join(home, ".torus-code", "os-locale.json")));

  const sameDay = onMac(home, { [ASK_LANGUAGES]: LANGUAGES_EN }, NOW + DAY_MS - 1);
  assert.equal(readOsLocale(sameDay.deps), "ja-JP", "1日以内なのに OS に聞き直した");
  assert.deepEqual(sameDay.calls, []);

  const nextDay = onMac(home, { [ASK_LANGUAGES]: LANGUAGES_EN }, NOW + DAY_MS + 1);
  assert.equal(readOsLocale(nextDay.deps), "en");
  assert.deepEqual(nextDay.calls, [ASK_LANGUAGES]);
});

test("macOS で言語の設定が変わったら、1日以内でも読み直す", () => {
  const home = tmpDir();
  assert.equal(readOsLocale(onMac(home, { [ASK_LANGUAGES]: LANGUAGES_JA }).deps), "ja-JP");
  const prefs = path.join(home, "Library", "Preferences", ".GlobalPreferences.plist");
  fs.mkdirSync(path.dirname(prefs), { recursive: true });
  fs.writeFileSync(prefs, "");
  const changedAt = new Date(NOW + 60_000);
  fs.utimesSync(prefs, changedAt, changedAt);

  const later = onMac(home, { [ASK_LANGUAGES]: LANGUAGES_EN }, NOW + 120_000);
  assert.equal(readOsLocale(later.deps), "en");
  assert.deepEqual(later.calls, [ASK_LANGUAGES]);
});

test("覚えた値が壊れていれば読み直す。覚えられないときも言語は返す", () => {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, ".torus-code"), { recursive: true });
  fs.writeFileSync(path.join(home, ".torus-code", "os-locale.json"), "{ 壊れている");
  const again = onMac(home, { [ASK_LANGUAGES]: LANGUAGES_JA });
  assert.equal(readOsLocale(again.deps), "ja-JP");
  assert.deepEqual(again.calls, [ASK_LANGUAGES]);

  // .torus-code がファイルなので、覚えておく場所を作れない
  const blocked = tmpDir();
  fs.writeFileSync(path.join(blocked, ".torus-code"), "");
  assert.equal(readOsLocale(onMac(blocked, { [ASK_LANGUAGES]: LANGUAGES_JA }).deps), "ja-JP");
});

test("CLI：環境変数も profile もないときは、OS の表示言語で出す", () => {
  const cases: [string, RegExp][] = [
    ["ja-JP", /使い方：torus/],
    ["en-US", /Usage: torus/],
  ];
  for (const [locale, expected] of cases) {
    // 実際の OS に聞かないよう、覚えた値を先に置いたホームで動かす
    const home = tmpDir();
    fs.mkdirSync(path.join(home, ".torus-code"), { recursive: true });
    fs.writeFileSync(path.join(home, ".torus-code", "os-locale.json"), JSON.stringify({ locale, checkedAt: Date.now() }));
    const out = runCli(["help"], { cwd: tmpDir(), env: { TORUS_LANG: "", HOME: home } }).stdout;
    assert.match(out, expected, `OS が ${locale} のとき`);
  }
});
