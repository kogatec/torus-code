import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copyPack, hashPackDir, PACK_LICENSE_FILE } from "../src/core/packs.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRO_PACK = path.join(ROOT, "packs", "pro-fintech-web3");

test("Team パックには BSL 1.1 のライセンスがあり、Change License は MIT", () => {
  const text = fs.readFileSync(path.join(PRO_PACK, PACK_LICENSE_FILE), "utf8");
  assert.match(text, /^Business Source License 1\.1/);
  assert.match(text, /Change License:\s+MIT License/);
  assert.match(text, /4\. Not to modify this License in any other way\./);
});

test("copyPack は Team パックのライセンスも写し、中身のハッシュは変えない", () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "torus-pack-license-"));
  const copied = path.join(dest, "pro-fintech-web3");
  try {
    copyPack(PRO_PACK, copied);
    assert.equal(
      fs.readFileSync(path.join(copied, PACK_LICENSE_FILE), "utf8"),
      fs.readFileSync(path.join(PRO_PACK, PACK_LICENSE_FILE), "utf8"),
    );
    assert.equal(hashPackDir(copied), hashPackDir(PRO_PACK));
  } finally {
    fs.rmSync(dest, { recursive: true, force: true });
  }
});

test("ライセンスを持たないパックを写しても LICENSE は作らない", () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "torus-pack-license-"));
  const copied = path.join(dest, "simple-readable");
  try {
    copyPack(path.join(ROOT, "packs", "simple-readable"), copied);
    assert.equal(fs.existsSync(path.join(copied, PACK_LICENSE_FILE)), false);
  } finally {
    fs.rmSync(dest, { recursive: true, force: true });
  }
});
