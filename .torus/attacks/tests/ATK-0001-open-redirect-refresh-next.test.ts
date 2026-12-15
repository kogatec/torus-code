// torus-attack: category=auth target=cloud/dashboard/lib/auth/flow.ts
// /auth/refresh?next= のオープンリダイレクト。
// safeNextPath は生の文字列で "//" を断るが、URL として正規化した後（ドット区間を畳んだ後）のパスは確かめない。
// "/.//host" は正規化で "//host" になり、handleRefresh が APP_URL の上で解決すると、ほかのホストへの絶対 URL になる。
// 攻撃者は、ログイン中の利用者に「APP_URL の /auth/refresh?next=%2F.%2F%2F（攻撃者のホスト）%2Fphish」を踏ませる。
import assert from "node:assert/strict";
import { test } from "node:test";
import { safeNextPath } from "../../../cloud/dashboard/lib/auth/flow.ts";
import { handleRefresh, type AuthResponse } from "../../../cloud/dashboard/lib/auth/handlers.ts";
import { collect, CONFIG, makeDeps, REFRESH_TOKEN_1 } from "../../../cloud/dashboard/test/auth-fixtures.ts";

const REFRESH_COOKIE = "__Host-torus-refresh";
/** 攻撃者のホストは .invalid（RFC 2606。どこにも解決されない）。どれもドット区間を畳むと "//attacker.invalid/phish" になる */
const PAYLOADS = ["/.//attacker.invalid/phish", "/..//attacker.invalid/phish", "/%2e//attacker.invalid/phish", "/x/..//attacker.invalid/phish"];

function redirectTarget(r: AuthResponse): URL {
  if (r.kind !== "redirect") assert.fail(`リダイレクトではない応答：${r.kind}`);
  return new URL(r.location);
}

/** ログイン中（リフレッシュトークンの Cookie あり）の利用者が /auth/refresh?next=… を開いたときの行き先 */
async function refreshWithNext(next: string): Promise<URL> {
  const deps = makeDeps();
  const r = await handleRefresh(deps, new URLSearchParams({ next }), new Map([[REFRESH_COOKIE, REFRESH_TOKEN_1]]), collect());
  return redirectTarget(r);
}

test("baseline: ログイン中の利用者は、更新のあと同じオリジンの next へ戻る", async () => {
  const target = await refreshWithNext("/repos/x?tab=allows");
  assert.equal(target.origin, CONFIG.appOrigin);
  assert.equal(`${target.pathname}${target.search}`, "/repos/x?tab=allows");
});

test("baseline: 生の文字列で // や \\ を含む next は / にする（既存の防御）", async () => {
  for (const next of ["//attacker.invalid/phish", "/\\attacker.invalid/phish"]) {
    const target = await refreshWithNext(next);
    assert.equal(target.origin, CONFIG.appOrigin, next);
    assert.equal(target.pathname, "/", next);
  }
});

test("attack: next にドット区間で // を作る値を入れても、更新のあと APP_URL 以外のオリジンへ送らない", async () => {
  for (const next of PAYLOADS) {
    const target = await refreshWithNext(next);
    assert.equal(target.origin, CONFIG.appOrigin, `next=${next} で ${target.href} へ送った（オープンリダイレクト）`);
  }
});

test("attack: safeNextPath の戻り値は、APP_URL の上で解決しても APP_URL と同じオリジン", () => {
  for (const next of PAYLOADS) {
    const safe = safeNextPath(next);
    assert.equal(new URL(safe, CONFIG.appOrigin).origin, CONFIG.appOrigin, `safeNextPath(${next}) が ${safe} を返した`);
  }
});
