import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { check } from "./core/checker.ts";
import { listPacks } from "./core/packs.ts";
import { BUNDLED_PACKS_DIR, findProjectRoot, projectPaths, relativeToRoot, writeFileAtomic, type ProjectPaths } from "./core/paths.ts";
import { TOOL_VERSION } from "./core/project.ts";
import {
  findPrincipleForExplain,
  renderCheckReport,
  renderExplain,
  renderFileContext,
  renderSessionContext,
  renderStyles,
} from "./core/render.ts";
import { initLang, t } from "./core/i18n.ts";
import { loadCompiled } from "./core/resolve.ts";
import { asPlain, isPlain, type PlainObject } from "./core/shape.ts";

function projectDirProp() {
  return { type: "string", description: t("mcp.prop.projectDir") };
}

/** ツールの説明は言語で変わるので、一覧を返すたびに作る */
const tools = () => [
  {
    name: "torus_principles",
    description: t("mcp.tool.principles"),
    inputSchema: {
      type: "object",
      properties: {
        project_dir: projectDirProp(),
        path: { type: "string", description: t("mcp.prop.path") },
      },
    },
  },
  {
    name: "torus_check",
    description: t("mcp.tool.check"),
    inputSchema: {
      type: "object",
      properties: {
        project_dir: projectDirProp(),
        paths: { type: "array", items: { type: "string" }, description: t("mcp.prop.paths") },
        diff_base: { type: "string", description: t("mcp.prop.diffBase") },
      },
    },
  },
  {
    name: "torus_explain",
    description: t("mcp.tool.explain"),
    inputSchema: {
      type: "object",
      properties: { project_dir: projectDirProp(), id: { type: "string", description: t("mcp.prop.id") } },
      required: ["id"],
    },
  },
  {
    name: "torus_record_decision",
    description: t("mcp.tool.record"),
    inputSchema: {
      type: "object",
      properties: {
        project_dir: projectDirProp(),
        decision: { type: "string", description: t("mcp.prop.decision") },
        principle_ids: { type: "array", items: { type: "string" }, description: t("mcp.prop.principleIds") },
      },
      required: ["decision"],
    },
  },
  {
    name: "torus_styles",
    description: t("mcp.tool.styles"),
    inputSchema: { type: "object", properties: {} },
  },
];

/** ツールの引数（中身の形は、使う所で確かめる） */
type Args = PlainObject;

/** 設定を探し始める場所。MCP サーバーはセッションを始めた場所で動くので、途中でフォルダを移ったときは project_dir が要る */
function startOf(args: Args, env: NodeJS.ProcessEnv): string {
  return path.resolve(String(args.project_dir ?? env.CLAUDE_PROJECT_DIR ?? process.cwd()));
}

function projectFor(start: string): ProjectPaths | null {
  const root = findProjectRoot(start);
  return root ? projectPaths(root) : null;
}

/** 設定が見つからないときの文。探した場所と、別のフォルダで作業しているときの渡し方を示す */
function notConfigured(start: string): string {
  return t("mcp.notConfigured", { start });
}

function text(t: string, isError = false) {
  return { content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) };
}

function today(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function callTool(name: string, args: Args, env: NodeJS.ProcessEnv) {
  if (!tools().some((t) => t.name === name)) return text(t("mcp.err.unknownTool", { name }), true);
  if (name === "torus_styles") return text(renderStyles(listPacks(BUNDLED_PACKS_DIR)));

  const start = startOf(args, env);
  const paths = projectFor(start);
  if (name === "torus_explain") {
    if (typeof args.id !== "string" || !args.id.trim()) return text(t("mcp.err.needId"), true);
    const found = findPrincipleForExplain(paths, paths ? loadCompiled(paths) : null, args.id);
    return found ? text(renderExplain(found)) : text(t("mcp.err.noPrinciple", { id: args.id }), true);
  }
  if (!paths) return text(notConfigured(start));
  const compiled = loadCompiled(paths);

  switch (name) {
    case "torus_principles": {
      const l0 = renderSessionContext(compiled);
      if (typeof args.path !== "string" || !args.path) return text(l0);
      const rel = relativeToRoot(paths.root, path.resolve(paths.root, args.path));
      if (rel === null) return text(t("mcp.err.outside", { path: args.path }), true);
      return text((renderFileContext(compiled, rel) ?? t("mcp.noExtraPoints", { file: rel })) + "\n\n" + l0);
    }
    case "torus_check": {
      const given = Array.isArray(args.paths) ? args.paths.map(String) : [];
      const result = check(paths, compiled, {
        paths: given,
        diffBase: typeof args.diff_base === "string" && args.diff_base ? args.diff_base : undefined,
      });
      return text(renderCheckReport(result));
    }
    case "torus_record_decision": {
      if (typeof args.decision !== "string" || !args.decision.trim()) return text(t("mcp.err.needDecision"), true);
      const ids = Array.isArray(args.principle_ids) ? args.principle_ids.map(String).filter(Boolean) : [];
      const decision = args.decision.replace(/\s*\n\s*/g, " ").trim();
      const line = t("mcp.decision.line", { date: today(), decision, ids: ids.length ? t("mcp.decision.ids", { list: ids.join(", ") }) : "" });
      const current = fs.existsSync(paths.decisions) ? fs.readFileSync(paths.decisions, "utf8") : t("decisions.header");
      writeFileAtomic(paths.decisions, current + (current.endsWith("\n") ? "" : "\n") + line + "\n");
      return text(t("mcp.recorded", { line }));
    }
    default:
      return text(t("mcp.err.unknownTool", { name }), true);
  }
}

function handle(msg: unknown, env: NodeJS.ProcessEnv): object | null {
  if (!isPlain(msg)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  // id のないものは通知なので、返事をしない
  if (msg.id === undefined) return null;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const params = asPlain(msg.params);
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "torus-code", version: TOOL_VERSION },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: tools() });
    case "tools/call":
      try {
        return reply(callTool(String(params.name ?? ""), asPlain(params.arguments), env));
      } catch (err) {
        return reply(text(t("mcp.err.generic", { message: (err as Error).message }), true));
      }
    default:
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
  }
}

/** 標準入出力で、1行1メッセージの JSON-RPC 2.0 を処理する */
export function runMcpServer(): void {
  const root = findProjectRoot(process.env.CLAUDE_PROJECT_DIR ?? process.cwd());
  initLang({ profileFile: root ? projectPaths(root).profile : undefined });
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let out: object | null;
    try {
      out = handle(JSON.parse(line), process.env);
    } catch (err) {
      out =
        err instanceof SyntaxError
          ? { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }
          : { jsonrpc: "2.0", id: null, error: { code: -32603, message: (err as Error).message } };
    }
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  });
}
