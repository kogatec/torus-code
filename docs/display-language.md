# Display language

Torus Code defaults to English for CLI reports and diagnostics, built-in rule
findings and repair advice, Claude Code hook messages, and MCP tool descriptions
and human-readable results. The OS display language and LANG, LC_ALL, and
LC_MESSAGES do not select the product language.

```sh
bin/torus --lang ja help
bin/torus check --lang=ja
TORUS_LANG=ja bin/torus status
TORUS_LANG=ja claude --plugin-dir /path/to/torus-code
```

Precedence: **`--lang en|ja` > `TORUS_LANG=en|ja` > English**. An unknown
environment value is ignored. An explicit option accepts only `en` or `ja`,
once, before the normal `--` positional-argument terminator. This does not
modify project or global configuration.

For the bundled Claude Code plugin, use the host's launch environment so both
hooks and the MCP server inherit TORUS_LANG. A manually configured local MCP
server can instead pass `--lang ja` before `mcp`. For a new generated Git
hook, the export's selected language is written into the check invocation.
Existing exports are not rewritten.

- The machine-readable CLI JSON and its original pack text, rule IDs,
  severities, fingerprints, exit behavior, file scope, and pack hashes are
  unchanged. MCP methods, schemas and codes and hook event/decision envelopes
  are unchanged. Tool descriptions, MCP content text, and hook notification
  texts are human-facing.
- Built-in English pack prose is displayed only when the rule/entry ID and
  source wording match the catalog. Custom project prose, examples, source
  snippets, exception reasons, recorded decisions, and other programs'
  diagnostic text stay as supplied. Stored settings are not migrated. If display files are unavailable, checks still run; translated text may fall back.
- The public tree has no settings GUI. Static workflow files and coding
  assistants' own replies are separate from this locale switch. This change
  does not provide a native Codex or Grok Build integration.

The bilingual UI translations and display-only pack catalog are separate from
the locked rule YAML. Run `node --test test/i18n.test.ts` locally to exercise
the language switch with harmless fixtures and no model calls.
