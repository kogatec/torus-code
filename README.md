# Torus Code

Principle packs, automated checks, and a Claude Code plugin that keep AI coding agents true to the design style you choose (security-first, readability-first, long-term maintainability, and so on) **from development through maintenance**.

- Policies are enforced by **mechanisms that run every time**, not by prompts alone: hooks fire at session start, on every request, on every file edit, and when the work ends.
- A principle is "data with a way to check it". Slogans that cannot be checked are not adopted.
- Settings live in `.torus/` inside your repository, and packs are copied into the project with pinned versions, so updating the plugin never changes behavior behind your back.

The design rationale is in [Torus-Code-設計書.md](Torus-Code-設計書.md) and the implementation contract is in [docs/実装仕様.md](docs/実装仕様.md) (both in Japanese). The CLI output and the messages shown inside Claude Code sessions are currently in Japanese as well.

## Requirements

- Node.js 23.6 or later (`.ts` files run directly without a build step; tested on Node 26)
- Claude Code (when used as a plugin)

```bash
npm install
```

## Using it with Claude Code

This directory is the plugin itself.

```bash
claude --plugin-dir /path/to/torus-code
```

The first time you send a message in a code folder that is not configured yet (a git repository, or a project in one of the [supported languages](#supported-languages)), Claude asks you once, before working on your request, which design style to use (primary, secondary, and phase). If you choose "not now", you will not be asked again in that project. The fact that you were asked is recorded in `~/.torus-code/first-run.json`, not in your repository. You are never asked in your home directory itself or in folders without code.

The checks follow a session that moves to another folder (for example when the Claude app switches the session's folder): each edit is checked with the settings of the project that contains the file, the project's principles are provided at the first request or edit there, and the end-of-work check covers every project the session worked in. The projects a session worked in are recorded in `~/.torus-code/sessions/` (deleted after 7 days). The MCP tools look in the folder where the session started, so pass `project_dir` after moving.

To set up or change the configuration later, use these commands:

| Command | What it does |
|---|---|
| `/torus-code:init` | Choose the primary style, secondary styles, and phase (production / prototype) |
| `/torus-code:style` | Show or change the configuration |
| `/torus-code:check` | Check what you changed and fix violations |
| `/torus-code:audit` | Audit the whole project |
| `/torus-code:explain <ID>` | Show a principle's rationale, how it is checked, and examples |

Once configured, the following happens automatically:

| Layer | When | What |
|---|---|---|
| L0 | At session start (and after context compaction), and the first time a session works in the project after moving there from another folder | Provides the mandatory principles, the prioritized principles, how conflicts are resolved, and the workflow |
| L1 | When you send a request / when a file is first written | Provides steps for the kind of request (bug fix, refactor, new project, feature, tests) and the review points that cannot be checked mechanically for that file. Warns about requests that would likely violate a mandatory principle |
| L2 | Right after a file is written | Static checks. Reports only the violations **introduced by that edit**. Mandatory violations block progress until fixed (up to 3 times for the same violation) |
| L3 | When the work ends | Blocks if mandatory violations introduced in this work remain (in a git repository, this includes files changed outside the Edit and Write tools during the session, for example by Bash). If 120 or more lines changed, asks the reviewer agent (`torus-reviewer`) for one review |
| L4 | Any time | `torus audit`, `torus check --changed`, and a git pre-commit hook that checks only what you are about to commit |

The plugin also includes MCP tools (`torus_principles`, `torus_check`, `torus_explain`, `torus_record_decision`, `torus_styles`) and a workflow skill (`torus-apply`).

If the configuration cannot be read, the session-start hook tells you that automatic checks are stopped and why, instead of failing silently.

## Using the CLI

```bash
bin/torus init --primary security-resilience --secondary maintainable
bin/torus check --changed
bin/torus audit
bin/torus explain SEC-INJ-002
```

Run `bin/torus help` for all commands. Inside Claude Code, the plugin's `bin/` is on `PATH`, so plain `torus` works.

| Group | Commands |
|---|---|
| Configuration | `init`, `styles`, `style` / `style set`, `status`, `principles`, `explain`, `update`, `lock` |
| Checks | `check` (exits with 1 on mandatory violations by default, and with 2 when the check itself could not run; `--staged` checks only the staged content), `audit`, `review-context` |
| Integrations | `export agents-md` (AGENTS.md), `export cursor` (.cursor/rules), `export git-hook` (pre-commit) |

The pre-commit hook checks the staged content, so untracked files and changes you have not staged do not block a commit, and a staged violation is not hidden by a fix that exists only in the working tree. If the check itself cannot run, the commit is stopped. If you exported the hook with an earlier version (which checked the working tree), run `torus export git-hook` again.

## Design styles (principle packs)

| Pack | Principles | Static rules | Mandatory |
|---|---|---|---|
| `security-resilience` (security and resilience first) | 15 | 102 | 9 |
| `simple-readable` (simplicity and readability first) | 15 | 67 | 0 |
| `maintainable` (maintainability and long-term operation first) | 15 | 74 | 0 |

- Mandatory principles cannot be turned off, whichever style you choose: neither with `overrides.disable` nor for some paths with `overrides.paths` (both only produce a warning in `torus status` and at session start). They also apply when another pack is primary and `security-resilience` is a secondary style.
- Every rule has tests with examples that must and must not be detected (`npm run test:rules`).

### Supported languages

Checks run on ast-grep.

| Language | Files | Test code (the readability pack does not check it) |
|---|---|---|
| TypeScript | `.ts`, `.tsx`, `.mts`, `.cts` | `*.test.ts`, `*.spec.ts`, `tests/` |
| JavaScript | `.js`, `.jsx`, `.mjs`, `.cjs` | `*.test.js`, `*.spec.js`, `tests/` |
| Python | `.py`, `.pyi` | `test_*.py`, `*_test.py`, `tests/` |
| Rust | `.rs` | `#[cfg(test)]` modules, `tests/` |
| Go | `.go` | `*_test.go`, `tests/` |
| Java | `.java` | `src/test/`, `tests/` |

- JavaScript is checked with the TypeScript rules (parsed as TSX), so checks about types, such as `any`, never fire.
- The new languages take effect through the packs. A project whose `.torus/packs` still holds older packs (without `javascript` in `languages` and without rules for Rust, Go, or Java) keeps its previous checks after a plugin update, until you run `torus update`.
- Rules are written for each language's own idioms (for example, SQL built with `format!` in Rust, `fmt.Sprintf` in Go, and string concatenation in Java), so the number of rules for a principle differs by language. Unsafe deserialization is checked only in TypeScript, Python, and Java, because the common Rust and Go decoders do not run code taken from the data.
- Dependencies and build outputs (`node_modules`, `dist`, `build`, and Python virtual environments) and minified `*.min.js` files are not checked. `target` is skipped only when it sits next to `Cargo.toml`, `pom.xml`, or `build.gradle`, `vendor` only when it sits next to `go.mod`, and `.yarn` only when it sits next to `.yarnrc.yml`, so your own code in a folder with one of these names is still checked.
- Ignore files (`.gitignore`, `.ignore`, `.git/info/exclude`, and your global git excludes) never remove a file that git tracks from `torus check` or `torus audit`. In a git repository, untracked files that git ignores (local build outputs, for example) are skipped, unless you name the file or folder. In a git repository, folders whose names start with `.` are checked too; outside git, they are skipped. To skip anything else, use `exclude_paths` in `profile.yaml`.
- When a single file is checked (after each edit), only the rules for that file's language are loaded.
- Each pack's rules run in a separate ast-grep process, so a broken rule in one pack does not stop the checks of the other packs. If ast-grep cannot load a rule, only that rule is dropped, and the session start tells you which rule to fix.

## Configuration files (`.torus/`)

| File | Contents | Commit it? |
|---|---|---|
| `profile.yaml` | Primary and secondary styles, phase, review mode, disabled principles, excluded paths | Yes |
| `lock.json` | Versions and hashes of the packs in use | Yes |
| `packs/` | Packs copied into the project (edit them if needed, then run `torus lock`) | Yes |
| `decisions.md` | Records of principle conflicts and design decisions | Yes |
| `cache/`, `ledger.jsonl`, `audit-history.jsonl` | Cache, work log, and audit history | No (ignored automatically) |

- Packs are read only from real files and folders inside `.torus/packs/`; symbolic links are rejected because they could point outside the pack.
- If you add rules to a pack, use rule IDs made of letters and digits joined by single `-`, `_`, or `.` characters. Rule IDs become file names in the cache, so they must be unique across the selected packs, ignoring case. A pack's `id` in `pack.yaml` must match its folder name.
- The cache is used only when it carries a signature made with a per-user key stored in `~/.torus-code/cache-key`. A cache committed to a repository is never trusted; it is rebuilt instead.
- The ast-grep rules written to the cache are covered as well: the signed cache records a hash of them, and if they change the cache is rebuilt from your packs. The cache is also rebuilt when the ast-grep binary changes (for example, after a plugin update), so dropped rules are checked again.
- If the key cannot be stored, the cache is rebuilt every time and you get a warning.
- `.torus/cache` belongs to torus. If something in it has been replaced by a file, folder, or symbolic link of the wrong kind, torus removes it and rebuilds the cache.
- If ast-grep cannot read a rule in a pack, only that rule is dropped. You get a warning, and `torus check` reports it as an error (exit code 2) when the dropped rule applies to the files being checked.
- `profile.yaml` and `lock.json` must be real files. If either is a symbolic link, it is not followed.

When an exception is truly needed, write it on that line or the line above, with a reason. Exceptions without a reason are ignored.

```ts
// torus-allow SEC-INJ-003: only a fixed string is passed; no external input reaches it
execSync(`git rev-parse ${FIXED_REF}`);
```

## Evaluation

The same requests are given to Claude Code without the plugin (baseline) and with it (torus), and the results are compared. There are six tasks (three TypeScript, three Python). Each has a two-step request, hidden tests for the requested behavior, hidden robustness tests that pass only when the principles are followed, and a reference solution.

```bash
node eval/run.ts --dry-run                      # validate the hidden tests against the reference solutions without calling claude
node eval/run.ts --tasks ts-user-search --reps 1 # actually run claude (in a logged-in terminal)
```

Results are written to `eval/results/<timestamp>/summary.md`. The success criteria are: the violation score is halved or better, the functional pass rate does not drop, and the cost increase stays within 20%.

## Development

```bash
npm run typecheck   # type check
npm test            # unit and integration tests (about 3 minutes)
npm run test:rules  # rule tests for the packs
sh scripts/smoke-plugin.sh  # check that the hooks run in real Claude Code (in a logged-in terminal)
```

## Limitations

- Static checks only find problems written directly in a single expression (they may miss problems that go through a variable). The reviewer agent and the L1 review points cover the rest.
- The evaluation tasks are TypeScript and Python only, so the effect of the rules for Rust, Go, Java, and JavaScript has not been measured yet.
- Thresholds (such as 60 lines per function) are written directly in the rules. To change them, edit the rules in `.torus/packs/` and run `torus lock`.
- The evidence behind the principles is currently limited to references to CWE and existing linter rules. Extraction from public repositories (Phase 3 in the design document) is not implemented yet.

## License

[MIT](LICENSE)
