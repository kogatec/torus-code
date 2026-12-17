import { execFileSync } from "node:child_process";
import { TextDecoder } from "node:util";
import ts from "typescript";
import { looksSensitive, observeNaming, type Definition } from "../src/intelligence/naming-observations.ts";

const maxFiles = 256;
const maxFileBytes = 128 * 1024;
const maxTotalBytes = 5 * 1024 * 1024;
const maxDefinitions = 40_000;
const gitTimeMs = 2500;
const deadline = Date.now() + 15_000;
const excluded = new Set(["dist", "build", "coverage", "node_modules", "vendor"]);
const fileName = /^[^\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]{1,240}$/u;
const sourceExt = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

function git(args: string[], maxBuffer: number, input?: string) {
  const timeout = Math.min(gitTimeMs, deadline - Date.now());
  if (timeout <= 0) throw Error("Snapshot read exceeded its time limit.");
  // Ignore caller checkout/config overrides. Never trigger hooks, filters, a remote, or lazy object retrieval.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0" };
  try {
    return execFileSync("git", ["-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`, "-c", "protocol.allow=never", ...args],
      { env, timeout, maxBuffer, input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
  } catch {
    throw Error("Cannot read the local Git snapshot within the preview limits.");
  }
}

function filesAt(commit: string) {
  const files: { file: string; object: string }[] = [];
  const raw = decoder.decode(git(["ls-tree", "-r", "-z", "--full-tree", commit], 1024 * 1024));
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const [metadata, file] = entry.split(/\t(.*)/s);
    const [mode, type, object] = metadata.split(" ");
    if (mode !== "100644" && mode !== "100755" || type !== "blob" || !oid.test(object ?? "")) continue;
    if (!file || !fileName.test(file) || !sourceExt.test(file) || /\.min\.[cm]?js$/i.test(file)
      || looksSensitive(file) || file.split("/").some(part => part.startsWith(".") || excluded.has(part.toLowerCase()))) continue;
    files.push({ file, object });
    if (files.length > maxFiles) throw Error("Snapshot has too many eligible files for this preview.");
  }
  return files;
}

function definitionsIn(file: string, content: string, definitions: Definition[]) {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  if ((source as ts.SourceFile & { parseDiagnostics: readonly unknown[] }).parseDiagnostics.length) {
    throw Error("An eligible file could not be parsed. The preview did not emit a partial report.");
  }
  const pending: ts.Node[] = [source];
  while (pending.length) {
    const node = pending.pop()!;
    if (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) ||
      ts.isMethodDeclaration(node)) {
      if (node.name && ts.isIdentifier(node.name)) {
        const position = node.name.getStart(source);
        const { line } = source.getLineAndCharacterOfPosition(position);
        definitions.push({ name: node.name.text, file, line: line + 1, position });
        if (definitions.length > maxDefinitions) throw Error("Snapshot has too many definitions for this preview.");
      }
    }
    ts.forEachChild(node, child => { pending.push(child); });
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log("From a project repository root: node /path/to/torus-code/scripts/repository-naming.ts");
    return;
  }
  if (args.length) throw Error("This preview accepts no paths, refs, or write options.");
  if (git(["rev-parse", "--show-prefix"], 1024).toString() !== "\n") {
    throw Error("Run this read-only preview from the Git checkout root.");
  }
  const commit = git(["rev-parse", "--verify", "HEAD^{commit}"], 1024).toString().trim();
  if (!oid.test(commit)) throw Error("No committed Git snapshot is available.");
  const files = filesAt(commit);
  const definitions: Definition[] = [];
  if (files.length) {
    const objects = files.map(({ object }) => object + "\n").join("");
    const headers = git(["cat-file", "--batch-check"], maxFiles * 100, objects).toString("ascii").trimEnd().split("\n");
    let bytes = 0;
    const sizes = files.map(({ object }, index) => {
      const [actual, type, size] = (headers[index] ?? "").split(" ");
      const value = Number(size);
      if (actual !== object || type !== "blob" || !/^[0-9]+$/.test(size ?? "")) {
        throw Error("A Git source blob was not available locally.");
      }
      bytes += value;
      if (!Number.isSafeInteger(value) || value > maxFileBytes || bytes > maxTotalBytes) {
        throw Error("Snapshot exceeds the source size limit for this preview.");
      }
      return value;
    });
    const content = git(["cat-file", "--batch"], maxTotalBytes + maxFiles * 100, objects);
    let start = 0;
    files.forEach(({ file }, index) => {
      const delimiter = content.indexOf(10, start);
      const end = delimiter + 1 + sizes[index];
      if (delimiter < 0 || content.toString("ascii", start, delimiter) !== headers[index] || content[end] !== 10) {
        throw Error("A Git source blob did not match its recorded size.");
      }
      definitionsIn(file, decoder.decode(content.subarray(delimiter + 1, end)), definitions);
      start = end + 1;
    });
    if (start !== content.length) throw Error("Unexpected trailing data in the Git snapshot.");
  }
  console.log(JSON.stringify({ version: "ri.naming-preview.v1", commit, files: files.length,
    ...observeNaming(definitions) }, null, 2));
}

try { main(); } catch (error) {
  console.error(error instanceof Error && !(error instanceof TypeError) ? error.message : "Cannot read the local source snapshot.");
  process.exitCode = 1;
}
