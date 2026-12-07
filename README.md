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
| `/torus-code:attack` | Attack only the code added since the last attack, right now (without waiting for the automatic request) |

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
| Configuration | `init`, `styles`, `style` / `style set`, `status`, `principles`, `explain`, `update`, `lock`, `cloud status` |
| Checks | `check` (exits with 1 on mandatory violations by default, and with 2 when the check itself could not run; `--staged` checks only the staged content), `audit`, `review-context`, `attack` (autonomous red team, see below) |
| Integrations | `export agents-md` (AGENTS.md), `export cursor` (.cursor/rules), `export git-hook` (pre-commit) |

The pre-commit hook checks the staged content, so untracked files and changes you have not staged do not block a commit, and a staged violation is not hidden by a fix that exists only in the working tree. If the check itself cannot run, the commit is stopped. If you exported the hook with an earlier version (which checked the working tree), run `torus export git-hook` again.

## Autonomous red team (`torus-attacker`)

Static checks cannot see design and business-logic holes such as tampering, double execution, missing authorization checks, and races. The `torus-attacker` subagent demonstrates them by writing **attack tests**. The CLI contains no LLM: the AI only decides what to attack and writes the tests. Choosing the material, registering, running, judging, recording, and every safety measure are done deterministically by the CLI.

An attack test asserts a property that a defense must have, so a failing test means the attack worked and a passing test means it is fixed. Each file holds `baseline: ...` tests (normal use works) and `attack: ...` tests (the defended property). A fixed attack stays in `.torus/attacks/` as a regression test, so commit it.

| Command | What it does |
|---|---|
| `torus attack [--changed] [--diff <ref>] [--json]` | Shows the material: critical areas (auth, payment, external API, DB write, crypto) in the changes, existing attacks, limits, and a test template |
| `torus attack record --file ... --title ... --category ... --target ... --scenario ... --fix ... [--expect-defended]` | Lints the test, assigns an ID (`ATK-0001`), renames the file, and adds it to `.torus/attacks/registry.json` |
| `torus attack run [--id ATK-xxxx] [--changed] [--json]` | Runs the tests and judges them. Exit code 0: nothing demonstrated, 1: an attack is demonstrated, 4: inconclusive, 3: refused by a safety measure, 2: usage error |
| `torus attack status [--json]` | Lists the registry |
| `torus attack waive <ID> --reason <text>` | A human accepts an attack (the agent never uses this) |
| `torus attack window [--start] [--json]` | Shows the work counted since the last attack and the material command for the new code. `--start` prints the command and starts counting again (used by `/torus-code:attack`) |

**Judging.** A run is `exploited` only if every `baseline:` test passes and at least one `attack:` test fails with an assertion error. A syntax error, a failed baseline, a `TypeError`, a timeout, or a missing runner is `inconclusive`, never a demonstrated hole. An attack that has never been seen failing is also `inconclusive` (`never-failed`) unless it was registered with `--expect-defended`. Supported runners: TypeScript and JavaScript (Node's built-in test runner) and Python (pytest, skipped when it is not installed). Rust, Go, and Java are detected as critical areas but cannot be run yet.

**When it triggers.** The Stop hook runs after every response, so it counts *work*: each response that changed the files to attack through Edit or Write (responses without new changes there are not counted). When the work since the last attack reaches `attackEvery` (default 5, from 1 to 100) in `.torus/profile.yaml`, it asks for the attacker and gives it a material command (`torus attack --diff <commit>`), so that only the code added since the last attack is attacked. Then it starts counting again. The count is kept for each checkout in `.torus/cache/attack-window.json`. Set `attackMode` to choose what counts:

- `auto` (default): work that changed critical areas
- `enabled`: work that changed any supported-language code
- `off`: the hook neither asks nor blocks (explicit `torus attack ...` and `/torus-code:attack` still work)

`attackEvery: 1` asks after every such piece of work. The attacker is told to aim for about 15 minutes, to run only its new attacks while it works, and to run every registered attack once at the end. Hash updates such as `createHash(...).update(...)`, `Object.create(...)`, and JavaScript `.add(...)` calls (Set, Map) do not count as DB writes.

The hook never runs tests; it reads the registry. It blocks finishing only while a demonstrated, unfixed attack exists (at most 2 times per attack per session, and not after 3 failed fix rounds). `TORUS_ATTACK_DISABLE=1` turns everything off.

**Safety measures.** Runs are refused when `NODE_ENV`, `APP_ENV`, `ENV`, `RAILS_ENV`, `FLASK_ENV`, or `TORUS_ENV` is `production`/`prod`, or when run from inside an attack test. The test gets a fresh environment from an allow-list (`PATH`, `LANG`, `LC_ALL`, `TZ`, plus a temporary `HOME`/`TMPDIR`, `NODE_ENV=test`, `TORUS_ATTACK=1`, `CI=1`, and dead proxies); parent secrets are not passed and `.env` is never read. Commands run as an argument array without a shell, from an allow-list of executables. The test path must stay inside `.torus/attacks/tests/` (checked again with `realpath`; symlinks are refused). Each test has a time limit (20 s; `TORUS_ATTACK_TIMEOUT_MS` overrides it) and the whole process group is killed on timeout. Counts are capped (5 tests per registration, 50 active attacks, 3 rounds per session). A static lint (applied to every file in the tests folder before each run) rejects process spawning, environment reads, external URLs, writes outside the temp folder, dynamic code, forced exits, and skipped tests. The test runs with a fresh temporary working directory. The test's sha256 is stored at registration; a modified test is `inconclusive` (`test-modified`; rebuild it with `record --replace <ID>`), and a PreToolUse hook refuses Write/Edit/MultiEdit/NotebookEdit on the registry and on registered `ATK-*` tests. Judging is conservative: a non-zero exit without a failure, an incomplete TAP report, a skipped attack, or no sandbox (node without `--permission`; Python unless `TORUS_ATTACK_ALLOW_UNSANDBOXED=1`) is `inconclusive`, and an attack that was once demonstrated stays demonstrated when a re-run cannot be judged. Git status is compared before and after the run, and any change outside the tests makes the attack `inconclusive` (`tampered`).

**Limits.** The lint is not complete. Isolation comes mainly from Node's permission model (read: project and temp folder, write: temp folder only, no child processes); it does not block network access (the dead proxies only make accidental calls fail fast), and Python tests are not sandboxed beyond the lint and the git status comparison. Network access is not blocked at the OS level (the permission model does not stop it, and the proxy settings only affect clients that honor them). If the registry is rewritten through Bash it cannot be protected locally, so run `torus attack run` in CI to confirm. For strong isolation, run in a container or CI. Code under test that reads its own secrets or config files is not fully contained. Keep `.torus/attacks/tests/` out of your project's own test run, or choose deliberately to adopt the tests as regression tests. The registry and scenarios describe holes, so decide what to publish before publishing a repository.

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
- Dependencies and build outputs (`node_modules`, `dist`, `build`, and Python virtual environments) and minified `*.min.js` files are not checked. `target` is skipped only when it sits next to `Cargo.toml`, `pom.xml`, or `build.gradle`, and `vendor` only when it sits next to `go.mod`, so your own code in a folder with one of these names is still checked.
- When a single file is checked (after each edit), only the rules for that file's language are loaded.

## Configuration files (`.torus/`)

| File | Contents | Commit it? |
|---|---|---|
| `profile.yaml` | Primary and secondary styles, phase, review mode, when to attack (`attackMode`, `attackEvery`), language (`lang`), disabled principles, excluded paths | Yes |
| `lock.json` | Versions and hashes of the packs in use | Yes |
| `packs/` | Packs copied into the project (edit them if needed, then run `torus lock`) | Yes |
| `attacks/` | Attack tests (`tests/`) and the attack registry (`registry.json`). They double as regression tests | Yes |
| `decisions.md` | Records of principle conflicts and design decisions | Yes |
| `cache/`, `ledger.jsonl`, `audit-history.jsonl` | Cache, work log, and audit history | No (ignored automatically) |

When an exception is truly needed, write it on that line or the line above, with a reason. Exceptions without a reason are ignored.

```ts
// torus-allow SEC-INJ-003: only a fixed string is passed; no external input reaches it
execSync(`git rev-parse ${FIXED_REF}`);
```

## Torus Cloud (optional)

Everything above works without Torus Cloud. If you use a Team plan, Torus Code can send the result of an audit or check to a webhook or to the dashboard, and it can unlock the Team packs (marked "(Team)" in `torus styles`). Nothing is ever sent unless you configure it, and no source code is ever sent (only counts per principle, the list of `torus-allow` exceptions, and project and tool information; see `cloud/contracts/`).

**Where the key is sent is decided only by the environment variable `TORUS_ENDPOINT`**, never by a committed file. A pull request can change committed files, and CI runs with your `TORUS_API_KEY`; if a committed file chose the destination, a pull request could send the key anywhere.

**Environment variables** (secrets and destinations live only here):

| Variable | Used for |
|---|---|
| `TORUS_API_KEY` | License check and upload to the dashboard |
| `TORUS_ENDPOINT` | The Torus Cloud base URL. For the dashboard it is `https://<host>/api`. No default: without it there is no license check and no upload |
| `TORUS_WEBHOOK_SECRET` | Optional. Adds an `X-Torus-Signature: sha256=<HMAC-SHA256 of the body>` header to every webhook request |
| the names in `url_env` | Webhook URLs (Slack incoming webhook URLs are secrets) |

`TORUS_ENDPOINT` and webhook URLs must be `https://` (`http://` only for `localhost` and `127.0.0.1`), with no credentials, no query string and no fragment. Redirects are never followed.

**Settings** that are not secret go in `.torus/cloud.json` (commit it with the project):

```json
{
  "webhooks": [
    { "url_env": "TORUS_SLACK_WEBHOOK_URL", "format": "slack", "events": ["audit.completed"] },
    { "url_env": "TORUS_WEBHOOK_URL", "format": "json", "events": ["audit.completed", "check.completed"] }
  ]
}
```

- `url_env` must match `^TORUS_[A-Z0-9_]+$` and must not be `TORUS_API_KEY`, `TORUS_ENDPOINT` or `TORUS_WEBHOOK_SECRET`. A webhook whose variable is not set is skipped.
- Any other key, including the old `endpoint`, is a configuration error.

**Commands**

| Command | What it does |
|---|---|
| `torus cloud status` | Shows the settings, `TORUS_ENDPOINT`, whether a key is set (never its value), your current plan, how long the license answer is valid, and the destinations (names only, never URLs) |
| `torus audit` | Sends `audit.completed` when a destination is configured. `--no-report` turns this off |
| `torus check --report` | Sends `check.completed` (meant for CI). Without `--report`, `check` sends nothing |

Hooks never send anything. A failed send never changes the exit code; you get one line about it (on stderr when you pass `--json`, so the JSON on stdout stays intact). If the check itself could not run to the end, nothing is sent and you are told so.

**Team packs.** To choose a pack marked `tier: pro` with `torus init` or `torus style set` (as primary or secondary), your license must include `pack:<id>`. Without it the command stops and tells you how to get access. Once a pack has been copied into `.torus/packs`, hooks, `check` and `resolve` do not ask again, so they stay fast and work offline. The Team pack that ships today (`pro-fintech-web3`) is bundled in this repository but is licensed separately, under the Business Source License 1.1 (see [License](#license)). The license check is advisory (see below); the license terms are what decide who may use a Team pack for commercial work.

**Offline behavior.** With no `TORUS_API_KEY` or no `TORUS_ENDPOINT` you run as OSS. The license check has a 3-second timeout and is not retried. If the server cannot be reached or answers badly, the last answer is used until it expires (`.torus/cache/license.json`, which stores only a SHA-256 of the key and the endpoint, and is used only when both match); otherwise you run as OSS. If the key is rejected, you run as OSS and the cache is removed. Each send times out after 5 seconds and is attempted at most 3 times in total (the first try included). Retries happen only after network errors, 5xx, 408 and 429, and every request carries an `Idempotency-Key`. Slack has no idempotency key, so for Slack webhooks only a failure to connect is retried; a timeout or a 5xx is not. Redirects (3xx) and other 4xx answers are never retried. License gating in an open-source CLI is advisory; the paid value is enforced on the server.

## Language

The messages that people and AI agents read (CLI output, hook messages, the context given at session start, and the findings) can be shown in English or Japanese. By default they follow the language of each person's computer. The language is decided as follows, from highest priority to lowest:

1. The `TORUS_LANG` environment variable (`ja` or `en`; any other value is ignored)
2. `lang` in `.torus/profile.yaml` (`ja` or `en`; optional)
3. The locale: `LC_ALL`, then `LC_MESSAGES`, then `LANG` (a value starting with `ja` means Japanese; any other non-empty value, including `C` and `POSIX`, means English)
4. The display language of the operating system: on macOS, the first language in System Settings → General → Language & Region (read with `defaults read -g AppleLanguages`); on Windows and other systems, the locale that `Intl` reports. Because hooks run often, the answer is kept for a day in `~/.torus-code/os-locale.json`; on macOS it is read again as soon as the language setting changes
5. The default, English (`en`)

Step 4 matters when the shell or app does not set a locale, as in the Claude Code desktop app on macOS. Write `lang` into the profile (`torus init --lang ja|en` or `torus style set --lang ja|en`) only when everyone on the project should see the same language; if you do not pass it, nothing is written and each person sees their own computer's language. `TORUS_LANG` overrides everything for one person or one machine. Principle IDs, command names, and option names are the same in both languages.

Each pack can carry English text in `locales/en.yaml`. When the language is English, the items found there replace the Japanese ones, and anything missing stays in Japanese.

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

- Everything in this repository except the Team packs: [MIT](LICENSE).
- Team packs (packs marked `tier: pro`, currently `packs/pro-fintech-web3/`): [Business Source License 1.1](packs/pro-fintech-web3/LICENSE).
  - Free for evaluation and for personal projects that are not commercial.
  - Using a Team pack in the development of commercial software, including in CI, needs a paid license.
  - Each version becomes MIT four years after it is first published under this license.

Versions released before this change (up to 0.6.0) were published under MIT and stay under MIT.
