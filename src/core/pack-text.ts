import type { Finding } from "./checker.ts";
import { currentLanguage, readDisplayJson } from "./i18n.ts";
import type { Pack, Principle } from "./packs.ts";

type Group = "pack" | "principle" | "rule";
type Catalog = Partial<Record<Group, Record<string, Record<string, unknown>>>>;
let cached: Catalog | undefined;

function displayCatalog(): Catalog {
  if (cached) return cached;
  const data = readDisplayJson(new URL("../../locales/public-pack-prose.en.json", import.meta.url));
  cached = data !== null && typeof data === "object" && !Array.isArray(data) ? data as Catalog : {};
  return cached;
}

/** Match ID and the exact published source prose. Unknown/edited local content is never guessed. */
function display(group: Group, id: string, field: string, original: string): string {
  if (currentLanguage() === "ja") return original;
  const entries = displayCatalog()[group];
  if (entries === null || typeof entries !== "object" || !Object.hasOwn(entries, id)) return original;
  const fields = entries[id];
  if (fields === null || typeof fields !== "object" || !Object.hasOwn(fields, field)) return original;
  const known = fields[field];
  return Array.isArray(known) && known[0] === original && typeof known[1] === "string" ? known[1] : original;
}

export function packName(id: string, name: string): string {
  return display("pack", id, "name", name);
}

export function packSummary(pack: Pack): Pick<Pack, "name" | "description" | "values" | "suited_for" | "tradeoffs" | "verification"> {
  const list = (key: string, strings: string[]) =>
    strings.map((value, i) => display("pack", pack.id, `${key}.${i}`, value));
  return {
    name: packName(pack.id, pack.name),
    description: display("pack", pack.id, "description", pack.description),
    values: list("values", pack.values),
    suited_for: list("suited_for", pack.suited_for),
    tradeoffs: list("tradeoffs", pack.tradeoffs),
    verification: Object.fromEntries(Object.entries(pack.verification ?? {}).map(([key, value]) =>
      [key, display("pack", pack.id, `verification.${key}`, value)])),
  };
}

export function principleSummary(p: Pick<Principle, "id" | "summary">): string {
  return display("principle", p.id, "summary", p.summary);
}

export function principleReview(p: Pick<Principle, "id" | "checks">): string | undefined {
  return p.checks.review === undefined ? undefined : display("principle", p.id, "checks.review", p.checks.review);
}

export function principleProse<T extends Principle>(p: T): T {
  return {
    ...p,
    title: display("principle", p.id, "title", p.title),
    summary: principleSummary(p),
    rationale: display("principle", p.id, "rationale", p.rationale),
    not_when: p.not_when?.map((value, i) => display("principle", p.id, `not_when.${i}`, value)),
    checks: {
      ...p.checks,
      review: principleReview(p),
      tests: p.checks.tests === undefined ? undefined : display("principle", p.id, "checks.tests", p.checks.tests),
      external: p.checks.external?.map((e, i) => ({ ...e, rule: display("principle", p.id, `checks.external.${i}.rule`, e.rule) })),
    },
  };
}

export function findingMessage(f: Pick<Finding, "ruleId" | "message">): string {
  return display("rule", f.ruleId, "message", f.message);
}

export function findingNote(f: Pick<Finding, "ruleId" | "note">): string | undefined {
  return f.note === undefined ? undefined : display("rule", f.ruleId, "note", f.note);
}
