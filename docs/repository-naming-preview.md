# Repository Intelligence: naming observations (preview)

This branch includes a separate, read-only CLI experiment for TypeScript and JavaScript. It does not change the normal Torus Code CLI, Claude Code plugin, checks, or rule packs.

Install this checkout's locked dependencies with Node.js 23.6 or newer. From the root of the local Git project you want to examine, run:

```sh
node /path/to/torus-code/scripts/repository-naming.ts
```

The command reads ordinary, eligible tracked files from the exact commit reported in the result. It does not read uncommitted edits, untracked files, symlinks, or submodule contents. Hidden paths, common generated/vendor folders and some sensitive-looking names are skipped. This is not secret scanning. Do not publish the output unless you have reviewed it: it may include repository-relative paths and words derived from source identifiers.

The output shows naming shapes, recurring prefixes and recurring words, with counts and up to three file/line examples per row. A definition counts once regardless of how often it is used. Prefixes and words only appear when shared by distinct names in at least two files. It reads declarations syntactically and does not resolve types, infer meaning or authorship, check behavior, or turn observations into rules. It is deliberately bounded and fails without a partial report when an input exceeds its limits or cannot be parsed. Run it again after committing a change to compare results.

No index or cache is saved, no source is written, and no model, MCP service, network service, or account is used. GUI, remote sharing, and context recovery are not offered by this command.

Run its synthetic tests from this Torus Code checkout:

```sh
node --test test/repository-naming-preview.test.ts
```
