// Deterministic observations from syntax, not project rules or inferred intent.
const shapes = ["lowercase", "uppercase", "lowerCamel", "UpperCamel", "lower_snake", "UPPER_SNAKE", "other"] as const;
type Shape = typeof shapes[number];
export type Definition = { name: string; file: string; line: number; position: number };
type Location = Pick<Definition, "file" | "line">;
type Bucket = { count: number; first: string; distinct: boolean; examples: Location[] };

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const plainName = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const word = /^[a-z]{3,24}$/;
const generic = new Set(["get", "set", "use", "new", "fetch", "find", "create", "update", "remove", "build", "make", "data", "item", "value"]);
export const looksSensitive = (s: string) =>
  /(?:^|[/_.-])(?:credentials?|secrets?|\.env|private)(?:$|[/_.-])|(?:gh[pousr]_|github_pat_|sk[_-])[A-Za-z0-9_-]{16,}|\bAKIA[A-Z0-9]{16}/i.test(s);

function shape(name: string): Shape {
  if (/^[a-z][a-z0-9]*$/.test(name)) return "lowercase";
  if (/^[A-Z][A-Z0-9]*$/.test(name)) return "uppercase";
  if (/^[a-z][a-zA-Z0-9]*$/.test(name)) return "lowerCamel";
  if (/^[A-Z][a-zA-Z0-9]*$/.test(name)) return "UpperCamel";
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(name)) return "lower_snake";
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(name)) return "UPPER_SNAKE";
  return "other";
}

function parts(name: string) {
  return name.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase().split(/_+| +|[0-9]+/).filter(Boolean);
}

function add(rows: Map<string, Bucket>, key: string, definition: Definition) {
  const row = rows.get(key) ?? { count: 0, first: definition.name, distinct: false, examples: [] };
  row.count++;
  row.distinct ||= row.first !== definition.name;
  if (row.examples.length < 3 && !row.examples.some(example => example.file === definition.file)) {
    row.examples.push({ file: definition.file, line: definition.line });
  }
  rows.set(key, row);
}

function report(rows: Map<string, Bucket>, repeated: boolean) {
  return [...rows].filter(([, row]) => !repeated || (row.distinct && row.examples.length >= 2))
    .sort(([ka, a], [kb, b]) => b.count - a.count || compare(ka, kb)).slice(0, 8)
    .map(([key, { count, examples }]) => ({ key, count, examples }));
}

export function observeNaming(definitions: readonly Definition[]) {
  const styles = new Map<string, Bucket>(), prefixes = new Map<string, Bucket>(), terms = new Map<string, Bucket>();
  let eligible = 0;
  const ordered = [...definitions].sort((a, b) => compare(a.file, b.file) || a.position - b.position);
  for (const definition of ordered) {
    if (!plainName.test(definition.name) || looksSensitive(definition.name)) continue;
    eligible++;
    add(styles, shape(definition.name), definition);
    const words = parts(definition.name);
    if (words.length > 1 && word.test(words[0])) add(prefixes, words[0], definition);
    for (const token of new Set(words)) {
      if (word.test(token) && !generic.has(token)) add(terms, token, definition);
    }
  }
  return { definitions: definitions.length, eligible, styles: report(styles, false),
    prefixes: report(prefixes, true), terms: report(terms, true) };
}
