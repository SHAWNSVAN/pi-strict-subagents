// pi-subagents-lean: one provider-facing facade over the full subagents runtime.
// Complete operation schemas stay local and are disclosed through help on demand.
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import subagents from "@tintinweb/pi-subagents/src/index.ts";
import { Text } from "@earendil-works/pi-tui";
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
const COLLAPSED_DISPLAY_SERVICE = Symbol.for(
  "@local/pi-collapsed-tools.display-service.v1",
);

type CollapsedDisplayTool = { name: string };
type CollapsedDisplayService = {
  readonly version: 1;
  decorate<T extends CollapsedDisplayTool>(tool: T): T;
};

function decorateWithCollapsedDisplay<T extends CollapsedDisplayTool>(tool: T): T {
  const services = globalThis as unknown as Record<PropertyKey, unknown>;
  const candidate = services[COLLAPSED_DISPLAY_SERVICE];
  if (!candidate || typeof candidate !== "object") return tool;
  const service = candidate as Partial<CollapsedDisplayService>;
  return service.version === 1 && typeof service.decorate === "function"
    ? service.decorate(tool)
    : tool;
}

type CapturedTool = ToolDefinition<any, any, any>;
type UpstreamExtension = (pi: ExtensionAPI) => void;
type FacadeOperation = "run" | "result" | "steer" | "help";

const SUBAGENT_TYPE_HELP = 'Agent type: worker, reviewer, researcher, or runner.';
const FACADE_PARAMETERS = Type.Object({
  op: Type.Unsafe<FacadeOperation>({
    type: "string",
    enum: ["run", "result", "steer", "help"],
  }),
  prompt: Type.Optional(Type.String({ description: "Task for run." })),
  description: Type.Optional(Type.String({ description: "3-5 word UI label for run." })),
  subagent_type: Type.Optional(
    Type.String({ description: SUBAGENT_TYPE_HELP }),
  ),
  run_in_background: Type.Optional(Type.Boolean({ description: "False waits for the result inline." })),
  agent_id: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  input: Type.Optional(Type.String({ description: "JSON object string for advanced parameters." })),
});

function capturePi(pi: ExtensionAPI, tools: Map<string, CapturedTool>): ExtensionAPI {
  return new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") {
        return (tool: CapturedTool) => {
          tools.set(tool.name, tool);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function renderParams(params: Record<string, unknown>): Record<string, unknown> {
  const { op: _op, input, ...common } = params;
  if (typeof input !== "string" || !input) return common;
  try {
    const parsed = JSON.parse(input) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ...(parsed as Record<string, unknown>), ...common }
      : common;
  } catch {
    return common;
  }
}

function getToolName(op: unknown): string {
  return op === "result" ? "get_subagent_result" : op === "steer" ? "steer_subagent" : "Agent";
}

const MAX_RUN_PROMPT_CHARS = 280;

export function validateRunPrompt(prompt: unknown): void {
  if (typeof prompt !== "string") return; // schema validation reports it
  const text = prompt.trim();
  if (text.length <= MAX_RUN_PROMPT_CHARS) return;
  throw new Error(
    `subagent run prompt is too long: ${text.length} chars exceeds ${MAX_RUN_PROMPT_CHARS}. ` +
    "Describe only the goal, scope, and acceptance criteria.",
  );
}

// Depth is locked structurally, not by prompt: only the four shipped roles may
// be dispatched. Built-in types (general-purpose can itself delegate, Explore,
// Plan) and unknown types (which may fall back to upstream defaults) are
// rejected here, before the engine sees them.
const ALLOWED_SUBAGENT_TYPES = ["worker", "reviewer", "researcher", "runner"] as const;
const ALLOWED_SUBAGENT_TYPE_SET = new Set<string>(ALLOWED_SUBAGENT_TYPES);

export function validateRunType(subagentType: unknown): string {
  if (typeof subagentType === "string") {
    const normalized = subagentType.trim().toLowerCase();
    if (ALLOWED_SUBAGENT_TYPE_SET.has(normalized)) return normalized;
  }
  throw new Error(
    `subagent_type must be one of "worker", "reviewer", "researcher", or "runner", got ${JSON.stringify(subagentType ?? null)}. ` +
    "Built-in and unknown types are rejected before dispatch so delegation depth stays locked.",
  );
}

export const DEFAULT_RESEARCHER_TOOLS = [
  "ext:pi-web-access-lean/web_access",
  "ext:pi-web-access/web_search",
  "ext:pi-web-access/source_check",
  "ext:pi-web-access/fetch_content",
  "ext:pi-web-access/get_search_content",
];

const EXT_SELECTOR = /^ext:[A-Za-z0-9][A-Za-z0-9._@-]*(?:\/[A-Za-z0-9][A-Za-z0-9._@-]*)?$/;
const MCP_SELECTOR = /^mcp__[A-Za-z0-9][A-Za-z0-9_-]*(?:__[A-Za-z0-9*][A-Za-z0-9_*-]*)?$/;
const isResearcherToolSelector = (value: unknown): value is string =>
  typeof value === "string" && (EXT_SELECTOR.test(value) || MCP_SELECTOR.test(value));

export function validateResearcherTools(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error(
      `researcherTools must be an array of ext: or mcp__ selectors, got ${JSON.stringify(value)}.`,
    );
  }
  const invalid = value.filter((entry) => !isResearcherToolSelector(entry));
  if (invalid.length > 0) {
    throw new Error(
      `researcherTools contains invalid selector(s): ${invalid.map((entry) => JSON.stringify(entry)).join(", ")}. ` +
      "Each entry must be an ext:<extension>[/<tool>] or mcp__<tool> selector.",
    );
  }
  return value as string[];
}

const RESEARCHER_GENERATED_MARKER = "<!-- pi-subagents-lean: generated from researcherTools -->";
const RESEARCHER_SCOPE_SENTINEL = "ext:pi-web-access/__pi_subagents_lean_no_tools__";

function researcherAgentTarget(): string {
  return join(getAgentDir(), "agents", "researcher.md");
}

function readGeneratedResearcherAgent(): { target: string; content: string } | undefined {
  const target = researcherAgentTarget();
  try {
    const content = readFileSync(target, "utf8");
    return content.includes(RESEARCHER_GENERATED_MARKER) ? { target, content } : undefined;
  } catch {
    return undefined;
  }
}

function removeGeneratedResearcherAgent(): void {
  const generated = readGeneratedResearcherAgent();
  if (!generated) return;
  try {
    unlinkSync(generated.target);
  } catch { /* already gone */ }
}

function materializeResearcherAgent(tools: string[]): void {
  const target = researcherAgentTarget();
  let existing: string | undefined;
  try {
    existing = readFileSync(target, "utf8");
  } catch { /* absent */ }
  if (existing !== undefined && !existing.includes(RESEARCHER_GENERATED_MARKER)) {
    throw new Error(
      `researcherTools cannot be applied because ${target} already exists and was not generated by pi-subagents-lean; ` +
      "remove that agent file or set its tools directly.",
    );
  }
  const shipped = readFileSync(new URL("./agents/researcher.md", import.meta.url), "utf8");
  const entries = ["read", "grep", "find", "ls", ...tools];
  const hasExt = tools.some((entry) => entry.startsWith("ext:"));
  const hasMcp = tools.some((entry) => entry.startsWith("mcp__"));
  if (hasMcp && !hasExt) entries.push(RESEARCHER_SCOPE_SENTINEL);
  let source = shipped.replace(/^tools:.*$/m, `tools: ${entries.join(", ")}`);
  if (!hasExt && !hasMcp) source = source.replace(/^extensions:.*$/m, "extensions: false");
  const content = `${source.replace(/\s*$/, "")}\n\n${RESEARCHER_GENERATED_MARKER}\n`;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

export function validateRunnerWorkspace(cwd: unknown): string {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new Error("runner requires a caller-supplied Git worktree; no working directory was provided.");
  }
  let dir = resolve(cwd);
  let gitPath: string | undefined;
  while (true) {
    const candidate = join(dir, ".git");
    let stat: ReturnType<typeof statSync> | undefined;
    try {
      stat = statSync(candidate);
    } catch { /* keep walking */ }
    if (stat?.isDirectory()) {
      throw new Error(`runner refuses to run in the main checkout ${dir}; supply a linked Git worktree.`);
    }
    if (stat?.isFile()) {
      gitPath = candidate;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`runner requires a caller-supplied Git worktree; ${cwd} is not inside a Git worktree.`);
    }
    dir = parent;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitPath!, "utf8"));
  if (!match) {
    throw new Error(`runner requires a caller-supplied Git worktree; ${gitPath} is not a Git worktree link.`);
  }
  const gitDir = resolve(dir, match[1]);
  if (!gitDir.split(sep).includes("worktrees")) {
    throw new Error(`runner refuses to run outside a linked Git worktree; ${dir} points to ${gitDir}.`);
  }
  return cwd;
}

// Models primed on Task-style tools often omit op or pass input as an object; repair only unambiguous cases.
function prepareFacadeArguments(args: unknown): any {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  let fields = args as Record<string, unknown>;
  if (fields.input && typeof fields.input === "object") fields = { ...fields, input: JSON.stringify(fields.input) };
  if (fields.op !== undefined) return fields;
  const run = fields.prompt !== undefined || fields.subagent_type !== undefined;
  const agent = fields.agent_id !== undefined;
  if (run === agent) return fields; // neither, or mixed run and agent_id signals
  if (run) return { ...fields, op: "run" };
  return { ...fields, op: fields.message !== undefined ? "steer" : "result" };
}


// Delegation policy (merged from the standalone delegation-policy extension):
// concurrency caps, not per-turn caps. Defaults are conservative for a
// laptop also running a local reviewer model: two workers, one reviewer
// (always foreground). Override in ~/.pi/agent/pi-subagents-lean.json:
// {"maxActiveWorkers": 2, "maxActiveReviewers": 1} (reload Pi to apply).
// Active background runs are tracked by agent id and released on their
// completion notification or a result lookup; caps are enforced here, not
// by prompt. Fresh context; a worker may be resumed once, reviewers stay fresh.
export interface SubagentsLeanConfig {
  maxActiveWorkers?: number;
  maxActiveReviewers?: number;
  researcherTools?: string[];
}

function clampCap(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? Math.floor(value) : NaN;
  return Number.isFinite(n) && n >= 1 && n <= 16 ? n : fallback;
}

function loadConfig(): SubagentsLeanConfig {
  try {
    const parsed = JSON.parse(readFileSync(
      join(homedir(), ".pi", "agent", "pi-subagents-lean.json"), "utf8",
    )) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as SubagentsLeanConfig;
    }
  } catch { /* no config file: defaults */ }
  return {};
}

export function createSubagentsFacade(
  upstream: UpstreamExtension = subagents,
  config: SubagentsLeanConfig = loadConfig(),
): (pi: ExtensionAPI) => void {
  const maxActiveWorkers = clampCap(config.maxActiveWorkers, 2);
  const maxActiveReviewers = clampCap(config.maxActiveReviewers, 1);
  const researcherTools = config.researcherTools === undefined
    ? undefined
    : validateResearcherTools(config.researcherTools);
  if (researcherTools && JSON.stringify(researcherTools) !== JSON.stringify(DEFAULT_RESEARCHER_TOOLS)) {
    materializeResearcherAgent(researcherTools);
  } else {
    removeGeneratedResearcherAgent();
  }
  return (pi: ExtensionAPI): void => {
    const tools = new Map<string, CapturedTool>();
    upstream(capturePi(pi, tools));
    const active = new Map<string, string>(); // agent id (or placeholder) -> subagent_type
    const resumed = new Set<string>(); // worker agent ids already resumed once
    const activeCount = (type: string) => {
      const reviewer = type === "reviewer";
      return [...active.values()].filter((t) => (t === "reviewer") === reviewer).length;
    };
    const releaseNotified = (text: unknown) => {
      if (typeof text !== "string") return;
      for (const m of text.matchAll(/<task-id>([^<]+)<\/task-id>/g)) active.delete(m[1]);
    };
    // Notifications are pi.sendMessage custom messages (steer while busy,
    // triggerTurn while idle), never a user prompt: read both shapes.
    pi.on("message_start", (e) => { if (e.message.role === "custom") releaseNotified(e.message.content); });
    pi.on("before_agent_start", (e) => releaseNotified("prompt" in e ? e.prompt : e.message.content));

    const facadeTool: ToolDefinition<typeof FACADE_PARAMETERS, any, any> = {
      name: "subagent",
      label: "Subagent",
      description: "Run or inspect subagents through one tool; use help for advanced parameters.",
      parameters: FACADE_PARAMETERS,
      promptGuidelines: [
        "subagent: op=run requires prompt (<=280 chars: goal, scope, acceptance criteria), description (3-5 words), and subagent_type (worker/reviewer/researcher/runner).",
        "subagent: result and steer need agent_id; steer needs message. Direct fields override input.",
        `subagent: foreground by default; parallel workers up to ${maxActiveWorkers} active via run_in_background:true, await notifications. Reviewer serial, one active. If blocked, use op=result with input '{"wait":true}'. Summarize; verify.`,
      ],
      prepareArguments: prepareFacadeArguments,
      renderCall(args, theme, context) {
        const prepared = prepareFacadeArguments(args);
        const routed = renderParams(prepared);
        const op = prepared.op;
        const target = tools.get(getToolName(op));
        if (target?.renderCall) {
          return target.renderCall(routed, theme, { ...context, args: routed });
        }
        return new Text(theme.fg("toolTitle", `subagent ${op}`), 0, 0);
      },
      renderResult(result, options, theme, context) {
        const facadeArgs = prepareFacadeArguments(context.args);
        const routed = renderParams(facadeArgs);
        const toolName = getToolName(facadeArgs.op);
        const target = tools.get(toolName);
        if (target?.renderResult) {
          return target.renderResult(result, options, theme, { ...context, args: routed });
        }
        const text = result.content
          .filter((entry): entry is { type: "text"; text: string } => entry.type === "text")
          .map((entry) => entry.text)
          .join("\n");
        return new Text(text, 0, 0);
      },
      async execute(callId, params, signal, onUpdate, ctx) {
        if (params.op === "help") {
          // Accept bare "run", JSON {"operation":"run"} / {"op":"run"}, or a
          // JSON-quoted string; anything else is reported, not silently
          // downgraded to the generic summary.
          let requested = params.input?.trim();
          if (requested?.startsWith("{") || requested?.startsWith('"')) {
            try {
              const parsed = JSON.parse(requested) as unknown;
              requested = typeof parsed === "string"
                ? parsed
                : parsed && typeof parsed === "object"
                  ? String((parsed as Record<string, unknown>).operation
                      ?? (parsed as Record<string, unknown>).op ?? "")
                  : "";
            } catch {
              requested = "";
            }
          }
          const helpToolName = requested === "run"
            ? "Agent"
            : requested === "result"
              ? "get_subagent_result"
              : requested === "steer"
              ? "steer_subagent"
              : undefined;
          const helpTool = helpToolName ? tools.get(helpToolName) : undefined;
          const text = helpTool
            ? `${requested} -> ${helpToolName}\n\n${helpTool.description ?? ""}\n\nParameters:\n${JSON.stringify(helpTool.parameters, null, 2)}`
            : params.input
              ? `Unrecognized help input ${JSON.stringify(params.input)}. Use op=help with input "run", "result", or "steer" (JSON {"operation":"run"} also works).`
              : "Subagent operations: run, result, steer. Use op=help with input set to one operation for its complete parameters.";
          return { content: [{ type: "text", text }], details: {} };
        }
        const toolName = getToolName(params.op);
        const target = tools.get(toolName);
        if (!target) {
          return {
            content: [{ type: "text", text: `subagent operation is unavailable: ${params.op}` }],
            details: {},
          };
        }
        const { op: _op, input, ...common } = params;
        let advanced: Record<string, unknown> = {};
        if (input) {
          try {
            const parsed = JSON.parse(input) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new Error("expected a JSON object");
            }
            advanced = parsed as Record<string, unknown>;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`subagent input is invalid JSON: ${message}`);
          }
        }
        const routedParams: Record<string, any> = { ...advanced, ...common };
        let resumeId: string | undefined;
        if (params.op === "run") {
          routedParams.subagent_type = validateRunType(routedParams.subagent_type);
          validateRunPrompt(routedParams.prompt);
          if (routedParams.subagent_type === "runner") validateRunnerWorkspace(ctx?.cwd);
          // Default to foreground: one-shot dispatch returns inline instead of
          // costing an extra result round-trip. Parallel dispatch opts in with
          // run_in_background: true.
          if (routedParams.run_in_background === undefined) routedParams.run_in_background = false;
          // Reviewer never runs in background: serial local verification.
          if (routedParams.subagent_type === "reviewer") routedParams.run_in_background = false;
          // Fresh context always: parent conversation never leaks in.
          // One exception: a worker may be resumed once for rework on the
          // same task (its own prior context is the point); reviewer is
          // always fresh so verification stays independent.
          routedParams.inherit_context = false;
          if (routedParams.resume !== undefined) {
            resumeId = String(routedParams.resume);
            if (routedParams.subagent_type !== "worker") {
              throw new Error("resume is worker-only; reviewer, researcher, and runner always run fresh.");
            }
            if (resumed.has(resumeId)) {
              throw new Error(`worker ${resumeId} was already resumed once; dispatch fresh for further rework.`);
            }
          }
          const cap = routedParams.subagent_type === "reviewer"
            ? maxActiveReviewers
            : maxActiveWorkers;
          if (activeCount(routedParams.subagent_type) >= cap) {
            throw new Error(
              routedParams.subagent_type === "reviewer"
                ? "reviewer runs are serial: one reviewer is already active. " +
                  "Wait for its result before dispatching the next review."
                : `subagent concurrency limit: ${cap} workers already active. ` +
                  "Wait for one to finish before dispatching more.",
            );
          }
        }
        const validationErrors = [...Value.Errors(target.parameters, routedParams)];
        if (validationErrors.length > 0) {
          const summary = validationErrors
            .map((error) => `${error.instancePath || "/"}: ${error.message}`)
            .join("; ");
          throw new Error(`subagent ${params.op} parameters are invalid: ${summary}`);
        }
        if (params.op !== "run") {
          const result = await target.execute(callId, routedParams, signal, onUpdate, ctx);
          if (params.op === "result" && routedParams.agent_id &&
              result?.details?.status !== "running" &&
              result?.details?.status !== "background") {
            active.delete(routedParams.agent_id);
          }
          return result;
        }
        // Reserve the slot before dispatch so parallel calls in one message
        // cannot race past the cap; swap the placeholder for the real agent
        // id once a background run reports it.
        const placeholder = `pending:${callId}`;
        active.set(placeholder, routedParams.subagent_type);
        if (resumeId !== undefined) resumed.add(resumeId);
        try {
          const result = await target.execute(callId, routedParams, signal, onUpdate, ctx);
          active.delete(placeholder);
          const agentId = result?.details?.agentId;
          if (routedParams.run_in_background && agentId) {
            active.set(agentId, routedParams.subagent_type);
          }
          return result;
        } catch (error) {
          active.delete(placeholder);
          if (resumeId !== undefined) resumed.delete(resumeId);
          throw error;
        }
      },
    };
    pi.registerTool(decorateWithCollapsedDisplay(facadeTool));
  };
}

export default createSubagentsFacade();
