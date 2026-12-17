import fs from "node:fs";
import path from "node:path";
import type { CheckResult, Finding } from "./checker.ts";
import { t } from "./i18n.ts";
import { displayNotice } from "./notices.ts";
import { findingMessage, findingNote, packName, packSummary, principleProse, principleReview, principleSummary } from "./pack-text.ts";
import { listPacks, type Level, type Pack, type Principle } from "./packs.ts";
import { BUNDLED_PACKS_DIR, languageOf, type ProjectPaths } from "./paths.ts";
import type { ActivePrinciple, Compiled } from "./resolve.ts";

export function levelLabel(level: Level): string {
  return t(`label.level.${level}`);
}

const LAYER_PATTERNS: [string, RegExp][] = [
  ["test", /(^|\/)(tests?|__tests__|spec)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$/],
  ["api_handler", /(^|\/)(routes?|handlers?|controllers?|api|endpoints?|views?)(\/|$)/],
  ["data_access", /(^|\/)(repositor(y|ies)|db|dao|models?|persistence|migrations?)(\/|$)|(repository|repo|dao|db)\.[a-z]+$/],
  ["external_call", /(^|\/)(clients?|gateways?|integrations?|adapters?|external)(\/|$)|client\.[a-z]+$/],
  ["service", /(^|\/)(services?|usecases?|application)(\/|$)/],
  ["domain", /(^|\/)(domain|entities|core)(\/|$)/],
  ["cli_entry", /(^|\/)(cli|bin|scripts?|commands?|cmd)(\/|$)|(^|\/)(main|cli|__main__)\.[a-z]+$/],
];

/** パスから、そのファイルが属しそうな層をすべて推測する */
export function guessLayers(relFile: string): string[] {
  const p = relFile.toLowerCase();
  return LAYER_PATTERNS.filter(([, re]) => re.test(p)).map(([layer]) => layer);
}

const KNOWN_AXES = new Set(["abstraction", "verbosity", "simplicity"]);

function axisName(axis: string): string {
  return KNOWN_AXES.has(axis) ? t(`label.axis.${axis}.name`) : axis;
}

function directionLabel(axis: string, dir: "more" | "less"): string {
  return t(KNOWN_AXES.has(axis) ? `label.axis.${axis}.${dir}` : `label.direction.${dir}`);
}

export function renderSessionContext(compiled: Compiled, automatic = true): string {
  const primary = compiled.packs.find((p) => p.role === "primary");
  const secondary = compiled.packs.filter((p) => p.role === "secondary");
  const secondaryText = secondary.length
    ? secondary.map((p) => t("ctx.session.secondaryItem", { name: packName(p.id, p.name), weight: p.weight })).join(t("list.sep"))
    : t("label.none");
  const lines: string[] = [
    t("ctx.session.title"),
    t("ctx.session.styles", {
      primary: primary ? packName(primary.id, primary.name) : compiled.profile.primary,
      secondary: secondaryText,
      phase: t(`label.phase.${compiled.profile.phase}`),
    }),
    "",
  ];
  const mandatory = compiled.principles.filter((p) => p.level === "mandatory");
  const others = compiled.principles.filter((p) => p.level !== "mandatory");
  if (mandatory.length) {
    lines.push(t("ctx.session.mandatoryTitle"));
    for (const p of mandatory) lines.push(`- [${p.id}] ${principleSummary(p)}`);
    lines.push(t("ctx.session.mandatoryNote"), "");
  }
  if (others.length) {
    lines.push(t("ctx.session.othersTitle"));
    for (const p of others.slice(0, 12)) lines.push(`- [${p.id}] ${principleSummary(p)}`);
    if (others.length > 12) {
      lines.push(t("ctx.session.more", { count: others.length - 12 }));
    }
    lines.push("");
  }
  if (compiled.axes.length) {
    lines.push(t("ctx.session.axesTitle"));
    for (const a of compiled.axes) {
      lines.push(
        t("ctx.session.axisLine", {
          axis: axisName(a.axis),
          direction: directionLabel(a.axis, a.preferred),
          winners: a.winners.join(", "),
          yielding: a.yielding.join(", "),
        }),
      );
    }
    lines.push("");
  }
  lines.push(
    t("ctx.session.workflowTitle"),
    t(automatic ? "ctx.session.autoCheck" : "export.manualCheck"),
    t("ctx.session.allow"),
    t("ctx.session.decisions"),
    t("ctx.session.report"),
  );
  return lines.join("\n");
}

function oneLine(text: string, max: number): string {
  const t = text.replace(/\s*\n\s*/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** そのファイルの言語・層に当てはまる有効な原則（rank 順）。layers は無視するか選べる */
function applicablePrinciples(compiled: Compiled, relFile: string, useLayers: boolean): ActivePrinciple[] {
  const lang = languageOf(relFile);
  if (!lang) return [];
  const layers = guessLayers(relFile);
  return compiled.principles.filter((p) => {
    const langs = p.applies_when?.languages;
    if (langs && langs.length && !langs.includes(lang)) return false;
    if (!useLayers) return true;
    const want = p.applies_when?.layers;
    if (!want || want.length === 0 || want.includes("any")) return true;
    return want.some((l) => layers.includes(l));
  });
}

export function renderFileContext(compiled: Compiled, relFile: string): string | null {
  const picked = applicablePrinciples(compiled, relFile, true)
    .filter((p) => p.checks.review)
    .slice(0, 5);
  if (picked.length === 0) return null;
  return [
    t("ctx.file.title", { file: relFile }),
    ...picked.map((p) => `- [${p.id}] ${oneLine(principleReview(p)!, 160)}`),
  ].join("\n");
}

/** レビュー役に渡す観点。renderFileContext が空なら、必須原則の review を使う */
export function reviewPointsFor(compiled: Compiled, relFile: string): string {
  const ctx = renderFileContext(compiled, relFile);
  if (ctx) return ctx;
  const mandatory = applicablePrinciples(compiled, relFile, false).filter(
    (p) => p.level === "mandatory" && p.checks.review,
  );
  if (mandatory.length === 0) return t("ctx.review.noPoints");
  return [t("ctx.review.mandatoryTitle"), ...mandatory.map((p) => `- [${p.id}] ${oneLine(principleReview(p)!, 160)}`)].join("\n");
}

const SEVERITY_RANK: Record<string, number> = { error: 0, warning: 1, info: 2, hint: 3 };

function findingLine(f: Finding, withSnippet: boolean): string {
  return `- L${f.line} [${f.principle}] ${findingMessage(f)}${withSnippet ? t("ctx.finding.snippet", { snippet: f.snippet }) : ""}`;
}

export function renderFindingsFeedback(
  file: string,
  findings: Finding[],
): { blocking: string | null; advisory: string | null } {
  const blocking = findings.filter((f) => f.blocking);
  const rest = findings
    .filter((f) => !f.blocking)
    .sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || a.line - b.line);

  let blockingText: string | null = null;
  if (blocking.length) {
    const ids = [...new Set(blocking.map((f) => f.principle))];
    const lines = [t("ctx.feedback.blockingTitle", { file })];
    for (const f of blocking) {
      lines.push(findingLine(f, true));
      if (f.note) lines.push(`  → ${findingNote(f)}`);
    }
    lines.push(t("ctx.feedback.allowHint", { id: ids.length === 1 ? ids[0] : t("ctx.feedback.idPlaceholder") }));
    blockingText = lines.join("\n");
  }

  let advisoryText: string | null = null;
  if (rest.length) {
    const high = rest.filter((f) => f.severity === "error" || f.severity === "warning");
    const low = rest.filter((f) => f.severity !== "error" && f.severity !== "warning");
    const lines = [t("ctx.feedback.advisoryTitle", { file })];
    for (const f of high) {
      lines.push(findingLine(f, false));
      if (f.note) lines.push(`  → ${findingNote(f)}`);
    }
    for (const f of low.slice(0, 5)) lines.push(findingLine(f, false));
    if (low.length > 5) lines.push(t("ctx.feedback.more", { count: low.length - 5 }));
    advisoryText = lines.join("\n");
  }
  return { blocking: blockingText, advisory: advisoryText };
}

/** 検査の結果を、人と AI が読む文章にする（torus check と MCP の torus_check） */
export function renderCheckReport(result: CheckResult): string {
  const lines: string[] = [];
  if (result.findings.length === 0) {
    // 検査が途中で止まったときは「指摘はありません」と言わない（読んだ人や AI が、問題なしと受け取るため）
    lines.push(
      result.errors.length > 0
        ? t("check.report.incomplete")
        : t("check.report.none", { files: result.filesScanned }),
    );
    if (result.waived.length) lines.push(t("check.report.waived", { count: result.waived.length }));
  } else {
    const byFile = new Map<string, Finding[]>();
    for (const f of result.findings) {
      const list = byFile.get(f.file) ?? [];
      list.push(f);
      byFile.set(f.file, list);
    }
    for (const file of [...byFile.keys()].sort()) {
      for (const f of byFile.get(file)!.sort((a, b) => a.line - b.line || a.column - b.column)) {
        lines.push(`${f.file}:${f.line}:${f.column} ${f.severity}${f.blocking ? ` ${t("label.mandatoryTag")}` : ""} [${f.principle}] ${findingMessage(f)}`);
      }
    }
    const count = (pred: (f: Finding) => boolean) => result.findings.filter(pred).length;
    lines.push(
      "",
      t("check.report.summary", {
        blocking: count((f) => f.blocking),
        error: count((f) => f.severity === "error"),
        warning: count((f) => f.severity === "warning"),
        info: count((f) => f.severity === "info" || f.severity === "hint"),
        waived: result.waived.length,
        invalid: result.invalidAllows.length,
      }),
    );
  }
  for (const e of result.errors) lines.push(t("label.note", { text: displayNotice(e) }));
  return lines.join("\n");
}

export function renderExplain(source: Principle & { pack?: string; packName?: string }): string {
  const p = principleProse(source);
  const lines: string[] = [`## [${p.id}] ${p.title}`, ""];
  const meta = [t("explain.level", { level: levelLabel(p.level) })];
  if (p.pack) meta.push(t("explain.pack", { name: packName(p.pack, p.packName ?? p.pack), id: p.pack }));
  lines.push(meta.join(t("explain.metaSep")), "", p.summary, "");
  if (p.rationale) lines.push(t("explain.rationale"), p.rationale, "");
  if (p.not_when && p.not_when.length) {
    lines.push(t("explain.notWhen"), ...p.not_when.map((s) => `- ${s}`), "");
  }
  const checks: string[] = [];
  if (p.checks.static && p.checks.static.length) checks.push(t("explain.static", { list: p.checks.static.join(", ") }));
  if (p.checks.review) checks.push(t("explain.review", { text: p.checks.review }));
  if (p.checks.tests) checks.push(t("explain.tests", { text: p.checks.tests }));
  for (const e of p.checks.external ?? []) checks.push(t("explain.external", { engine: e.engine, rule: e.rule }));
  if (checks.length) lines.push(t("explain.checks"), ...checks, "");
  if (p.example) {
    lines.push(t("explain.example"), t("explain.bad"), "```", String(p.example.bad).trim(), "```", t("explain.good"), "```", String(p.example.good).trim(), "```", "");
  }
  if (p.tensions && p.tensions.length) {
    lines.push(
      t("explain.tensions"),
      ...p.tensions.map((x) => t("explain.tensionItem", { axis: axisName(x.axis), direction: directionLabel(x.axis, x.direction) })),
      "",
    );
  }
  return lines.join("\n").trimEnd();
}

export function renderStyles(packs: Pack[]): string {
  return packs
    .map((pack) => {
      const mandatory = pack.principles.filter((p) => p.level === "mandatory").length;
      const display = packSummary(pack);
      const lines = [t("styles.heading", { name: display.name, id: pack.id }), display.description, ""];
      lines.push(t("styles.values", { list: display.values.join(t("list.sep")) }));
      if (display.suited_for.length) lines.push(t("styles.suitedFor"), ...display.suited_for.map((s) => `- ${s}`));
      if (display.tradeoffs.length) lines.push(t("styles.tradeoffs"), ...display.tradeoffs.map((s) => `- ${s}`));
      lines.push(t("styles.count", { count: pack.principles.length, mandatory }));
      const verification = Object.entries(display.verification ?? {});
      if (verification.length) {
        lines.push(t("styles.verification"), ...verification.map(([k, v]) => t("styles.verificationItem", { key: k, value: String(v) })));
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

/** 有効な原則 → プロジェクトのパック → 同梱パックの順で、原則を探す */
export function findPrincipleForExplain(
  paths: ProjectPaths | null,
  compiled: Compiled | null,
  id: string,
): (Principle & { pack?: string; packName?: string }) | null {
  const want = id.trim().toUpperCase();
  const active = compiled?.principles.find((p) => p.id === want);
  if (active) return active;
  const dirs = [paths?.packsDir, BUNDLED_PACKS_DIR].filter((d): d is string => !!d && fs.existsSync(path.resolve(d)));
  for (const dir of dirs) {
    for (const pack of listPacks(dir)) {
      const found = pack.principles.find((p) => p.id === want);
      if (found) return { ...found, pack: pack.id, packName: pack.name };
    }
  }
  return null;
}
