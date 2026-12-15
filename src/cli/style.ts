import path from "node:path";
import readline from "node:readline/promises";
import { assertPackEntitlements } from "../core/cloud-ops.ts";
import { listPacks } from "../core/packs.ts";
import { BUNDLED_PACKS_DIR, projectPaths, relativeToRoot } from "../core/paths.ts";
import { type Phase } from "../core/profile.ts";
import { initProject, setStyle, type StyleChoice } from "../core/project.ts";
import { renderStyles } from "../core/render.ts";
import { loadCompiled, type Compiled } from "../core/resolve.ts";
import { setLang, t } from "../core/i18n.ts";
import { usage, parse, out, startDir, configuredPaths, oneOf } from "./common.ts";

/** 設計スタイルを選ぶ・見る（init・styles・style） */

function parseSecondary(items: string[]): { pack: string; weight: number }[] {
  return items.map((item) => {
    const [pack, w] = item.split(":");
    const weight = w === undefined ? 0.5 : Number(w);
    if (!pack || !(weight > 0 && weight < 1)) {
      throw new Error(t("cli.err.secondary", { item }));
    }
    return { pack, weight };
  });
}

const PHASES = ["production", "prototype"] as const;
const REVIEWS = ["auto", "off", "always"] as const;
const LANG_CHOICES = ["ja", "en"] as const;
const phaseLabel = (phase: Phase): string => t(`label.phase.${phase}`);

/** 今の設計スタイルの要約（主・副・段階・原則の数） */
export function describeSetup(compiled: Compiled): string[] {
  const primary = compiled.packs.find((p) => p.role === "primary");
  const secondary = compiled.packs.filter((p) => p.role === "secondary");
  const mandatory = compiled.principles.filter((p) => p.level === "mandatory").length;
  return [
    t("cli.setup.primary", { name: primary?.name ?? "", id: primary?.id ?? "" }),
    t("cli.setup.secondary", {
      list: secondary.length
        ? secondary.map((p) => t("cli.setup.secondaryItem", { name: p.name, id: p.id, weight: p.weight })).join(t("list.sep"))
        : t("cli.setup.none"),
    }),
    t("cli.setup.phase", { phase: phaseLabel(compiled.profile.phase), review: compiled.profile.review }),
    t("cli.setup.principles", { count: compiled.principles.length, mandatory, rules: compiled.rules.length }),
  ];
}

async function ask(rl: readline.Interface, question: string): Promise<string> {
  return (await rl.question(question)).trim();
}

async function promptChoice(): Promise<StyleChoice> {
  const packs = listPacks(BUNDLED_PACKS_DIR);
  out(renderStyles(packs));
  out();
  out(t("cli.prompt.styles"));
  packs.forEach((p, i) => out(t("cli.prompt.styleItem", { n: i + 1, name: p.name, id: p.id })));
  out();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const pick = (answer: string): string => {
      const byNumber = packs[Number(answer) - 1];
      const found = byNumber ?? packs.find((p) => p.id === answer);
      if (!found) throw new Error(t("cli.err.noSuchStyle", { answer }));
      return found.id;
    };
    const primary = pick(await ask(rl, t("cli.prompt.primary")));
    const secondaryAnswer = await ask(rl, t("cli.prompt.secondary"));
    const secondary = secondaryAnswer
      ? secondaryAnswer.split(",").map((s) => ({ pack: pick(s.trim()), weight: 0.5 }))
      : [];
    const phaseAnswer = await ask(rl, t("cli.prompt.phase"));
    const phase: Phase = phaseAnswer === "2" || phaseAnswer === "prototype" ? "prototype" : "production";
    return { primary, secondary, phase };
  } finally {
    rl.close();
  }
}

/** 設計スタイルを選んでプロジェクトに設定する（`torus init`） */
export async function cmdInit(args: string[]): Promise<number> {
  const { values } = parse(args, {
    primary: { type: "string" },
    secondary: { type: "string", multiple: true },
    phase: { type: "string" },
    review: { type: "string" },
    lang: { type: "string" },
    force: { type: "boolean" },
  });
  const lang = oneOf(values.lang, LANG_CHOICES, "--lang");
  if (lang) setLang(lang);
  const root = startDir(values);
  const paths = projectPaths(root, values["torus-dir"] ? path.resolve(values["torus-dir"]) : undefined);
  let choice: StyleChoice;
  if (values.primary) {
    choice = {
      primary: values.primary,
      secondary: parseSecondary(values.secondary ?? []),
      phase: oneOf(values.phase, PHASES, "--phase"),
      review: oneOf(values.review, REVIEWS, "--review"),
      lang,
    };
  } else if (process.stdin.isTTY) {
    choice = await promptChoice();
    choice.review = oneOf(values.review, REVIEWS, "--review");
    choice.lang = lang;
  } else {
    process.stderr.write(t("cli.errorPrefix", { message: t("cli.err.needPrimary") }) + "\n\n" + usage());
    return 2;
  }
  await assertPackEntitlements(paths, [choice.primary, ...choice.secondary.map((s) => s.pack)]);
  const compiled = initProject(paths, choice, { force: values.force === true });
  out(t("cli.init.done"));
  for (const line of describeSetup(compiled)) out(line);
  out(t("cli.init.files"));
  const shown = (f: string) => relativeToRoot(paths.root, f) ?? f;
  for (const f of [paths.profile, paths.lock, paths.decisions, path.join(paths.torusDir, ".gitignore")]) out(`  ${shown(f)}`);
  for (const p of compiled.packs) out(`  ${shown(path.join(paths.packsDir, p.id))}/`);
  return 0;
}

/** 選べる設計スタイルの一覧を出す（`torus styles`） */
export function cmdStyles(args: string[]): number {
  const { values } = parse(args, { json: { type: "boolean" } });
  const packs = listPacks(BUNDLED_PACKS_DIR);
  if (values.json) {
    out(
      JSON.stringify(
        packs.map((p) => ({
          id: p.id,
          version: p.version,
          name: p.name,
          description: p.description,
          values: p.values,
          suited_for: p.suited_for,
          tradeoffs: p.tradeoffs,
          tier: p.tier ?? "free",
          principles: p.principles.length,
          mandatory: p.principles.filter((x) => x.level === "mandatory").length,
          verification: p.verification ?? {},
        })),
        null,
        2,
      ),
    );
  } else {
    out(renderStyles(packs));
  }
  return 0;
}

/** 今の設計スタイルを出し、`set` で変える（`torus style [set]`） */
export async function cmdStyle(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, {
    primary: { type: "string" },
    secondary: { type: "string", multiple: true },
    phase: { type: "string" },
    review: { type: "string" },
    lang: { type: "string" },
  });
  const lang = oneOf(values.lang, LANG_CHOICES, "--lang");
  if (lang) setLang(lang);
  const paths = configuredPaths(values);
  const sub = positionals[0];
  if (sub === undefined) {
    for (const line of describeSetup(loadCompiled(paths))) out(line);
    return 0;
  }
  if (sub !== "set") throw new Error(t("cli.err.styleSub", { sub }));
  const change: Partial<StyleChoice> = {};
  if (values.primary) change.primary = values.primary;
  if (values.secondary) {
    const items: string[] = values.secondary;
    change.secondary = items.length === 1 && items[0] === "none" ? [] : parseSecondary(items);
  }
  change.phase = oneOf(values.phase, PHASES, "--phase");
  change.review = oneOf(values.review, REVIEWS, "--review");
  change.lang = lang;
  if (!change.primary && !change.secondary && !change.phase && !change.review && !change.lang) {
    throw new Error(t("cli.err.styleNothing"));
  }
  await assertPackEntitlements(paths, [...(change.primary ? [change.primary] : []), ...(change.secondary ?? []).map((s) => s.pack)]);
  const compiled = setStyle(paths, change);
  out(t("cli.style.done"));
  for (const line of describeSetup(compiled)) out(line);
  return 0;
}
