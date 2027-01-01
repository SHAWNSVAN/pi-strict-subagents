// pi-subagents-lean: one provider-facing facade over the full subagents runtime.
// Complete operation schemas stay local and are disclosed through help on demand.
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import subagents from "@tintinweb/pi-subagents/src/index.ts";
import { Text } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
const COLLAPSED_DISPLAY_SERVICE = Symbol.for(
  "@local/pi-collapsed-tools.display-service.v1",
);

type CollapsedDisplayTool = { name: string };
type CollapsedDisplayService = {
  readonly version: 1;
  decorate<T extends CollapsedDisplayTool>(tool: T): T;
};

interface ProcessOutcome {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  error?: string;
}

const MAX_PROCESS_CAPTURE_CHARS = 16_384;
const PROCESS_KILL_GRACE_MS = 500;

function runCommandBoundary(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ stdout: "", stderr: "", code: null, signal: null, timedOut: false, aborted: true });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const proc = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const append = (current: string, chunk: Buffer | string) => {
      if (current.length >= MAX_PROCESS_CAPTURE_CHARS) return current;
      return `${current}${chunk.toString()}`.slice(0, MAX_PROCESS_CAPTURE_CHARS);
    };
    const killTree = (signal: NodeJS.Signals) => {
      if (!proc.pid) return;
      try {
        if (process.platform !== "win32") process.kill(-proc.pid, signal);
        else proc.kill(signal);
      } catch {
        try { proc.kill(signal); } catch { /* already exited */ }
      }
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null, error?: string) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.signal?.removeEventListener("abort", onAbort);
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      resolve({ stdout, stderr, code, signal, timedOut, aborted, error });
    };
    const terminate = () => {
      killTree("SIGTERM");
      forceKillTimer = setTimeout(() => {
        killTree("SIGKILL");
        finish(exitCode, exitSignal ?? "SIGKILL");
      }, PROCESS_KILL_GRACE_MS);
      forceKillTimer.unref?.();
    };
    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (exited) {
        finish(exitCode, exitSignal);
        return;
      }
      terminate();
    };
    proc.stdout?.on("data", (chunk) => { stdout = append(stdout, chunk); });
    proc.stderr?.on("data", (chunk) => { stderr = append(stderr, chunk); });
    proc.on("error", (error) => {
      if (!proc.pid) finish(null, null, error.message);
      else stderr = append(stderr, error.message);
    });
    proc.on("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (timedOut || aborted) finish(code, signal);
    });
    proc.on("close", (code, signal) => finish(code ?? exitCode, signal ?? exitSignal));
    if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (exited) {
          finish(exitCode, exitSignal);
          return;
        }
        terminate();
      }, options.timeoutMs);
    }
  });
}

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
type FacadeOperation = "run" | "result" | "steer" | "reply" | "help";

export const DEFAULT_CONTACT_TIMEOUT_MINUTES = 20;
export const DEFAULT_MAX_SUBAGENT_SPAWNS_PER_RUN = 64;
export const DEFAULT_GATE_TIMEOUT_MINUTES = 10;
export const AGENT_DISPATCH_MARKER = "[AGENT-DISPATCH]";

function markGeneratedText(text: string): string {
  if (text.startsWith(AGENT_DISPATCH_MARKER)) return text;
  return text ? `${AGENT_DISPATCH_MARKER}\n${text}` : AGENT_DISPATCH_MARKER;
}

function markGeneratedMessageContent(content: unknown): unknown {
  if (typeof content === "string") return markGeneratedText(content);
  if (!Array.isArray(content)) return content;
  return content.map((block) => {
    if (
      block
      && typeof block === "object"
      && (block as any).type === "text"
      && typeof (block as any).text === "string"
    ) {
      return { ...block, text: markGeneratedText((block as any).text) };
    }
    return block;
  });
}
export const CONTACT_FOREGROUND_GUIDANCE =
  "contact_supervisor 需要 run_in_background:true；前台请返回 blocked 说明卡点";
const CONTACT_BRIDGE_KEY = Symbol.for("pi-subagents-lean.contact-supervisor.v1");
const CONTACT_SUPERVISOR_DESCRIPTION =
  "Ask the parent a blocked question and wait for its reply. Only background worker/runner runs may wait; foreground runs must return blocked instead.";
const CONTACT_SUPERVISOR_PARAMETERS = Type.Object({
  question: Type.String({ description: "One concrete question for the parent." }),
  context: Type.Optional(Type.String({ description: "Concise context for the question." })),
});

type ContactOutcome =
  | { status: "replied"; message: string }
  | { status: "blocked"; reason: string }
  | { status: "error"; message: string };

type ContactBridge = {
  contact(
    sessionName: string,
    question: string,
    context: string | undefined,
    signal?: AbortSignal,
  ): Promise<ContactOutcome>;
};

function contactOutcomeResult(outcome: ContactOutcome) {
  if (outcome.status === "replied") {
    return {
      content: [{ type: "text" as const, text: `Supervisor reply:\n${outcome.message}` }],
      details: { status: "replied" },
    };
  }
  if (outcome.status === "error") {
    return {
      content: [{ type: "text" as const, text: outcome.message }],
      details: { status: "error" },
    };
  }
  const reasonText = outcome.reason === "timeout"
    ? "parent reply timed out"
    : `contact wait stopped (${outcome.reason})`;
  return {
    content: [{
      type: "text" as const,
      text: `Status: blocked\n${reasonText}. Return blocked and explain the blocker.`,
    }],
    details: { status: "blocked", reason: outcome.reason },
  };
}

function registerContactSupervisorTool(pi: ExtensionAPI): void {
  const cancels = new Set<() => void>();
  pi.on("session_shutdown", () => {
    for (const cancel of [...cancels]) cancel();
  });
  const tool: ToolDefinition<typeof CONTACT_SUPERVISOR_PARAMETERS, any, any> = {
    name: "contact_supervisor",
    label: "Contact Supervisor",
    description: CONTACT_SUPERVISOR_DESCRIPTION,
    parameters: CONTACT_SUPERVISOR_PARAMETERS,
    async execute(_callId, params, signal, _onUpdate, ctx) {
      const bridge = (globalThis as Record<PropertyKey, unknown>)[CONTACT_BRIDGE_KEY] as
        | ContactBridge
        | undefined;
      const manager = (ctx as any)?.sessionManager;
      const sessionName = manager?.getSessionName?.();
      if (!bridge || typeof sessionName !== "string" || !sessionName) {
        return contactOutcomeResult({ status: "error", message: CONTACT_FOREGROUND_GUIDANCE });
      }
      const localAbort = new AbortController();
      const abort = () => localAbort.abort();
      const cancel = () => localAbort.abort();
      cancels.add(cancel);
      if (signal?.aborted) localAbort.abort();
      else signal?.addEventListener("abort", abort, { once: true });
      try {
        const outcome = await bridge.contact(sessionName, params.question, params.context, localAbort.signal);
        return contactOutcomeResult(outcome);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return contactOutcomeResult({ status: "error", message: `${CONTACT_FOREGROUND_GUIDANCE} (${message})` });
      } finally {
        cancels.delete(cancel);
        signal?.removeEventListener("abort", abort);
      }
    },
  };
  pi.registerTool(decorateWithCollapsedDisplay(tool));
}

const SUBAGENT_TYPE_HELP = 'Agent type: worker, reviewer, researcher, or runner.';

function reuseAgentField(schema: any): any {
  const descriptors = Object.getOwnPropertyDescriptors(schema);
  delete descriptors.description;
  return Object.create(Object.getPrototypeOf(schema), descriptors);
}

function createFacadeParameters(agentParameters: any) {
  const agentProperties = agentParameters?.properties ?? {};
  const forwarded: Record<string, any> = {};
  for (const key of ["model", "thinking"]) {
    if (agentProperties[key]) forwarded[key] = reuseAgentField(agentProperties[key]);
  }
  return Type.Object({
    op: Type.Unsafe<FacadeOperation>({
      type: "string",
      enum: ["run", "result", "steer", "reply", "help"],
    }),
    prompt: Type.Optional(Type.String()),
    description: Type.Optional(Type.String({ description: "UI label." })),
    subagent_type: Type.Optional(
      Type.String({ description: SUBAGENT_TYPE_HELP }),
    ),
    run_in_background: Type.Optional(Type.Boolean({ description: "False waits inline." })),
    ...forwarded,
    agent_id: Type.Optional(Type.String()),
    message: Type.Optional(Type.String()),
    input: Type.Optional(Type.String({ description: "Advanced JSON object." })),
  });
}

function capturePi(
  pi: ExtensionAPI,
  tools: Map<string, CapturedTool>,
  hooks?: {
    sendMessage?: (message: any, options?: any) => void;
    on?: (event: string, handler: (...args: any[]) => any) => unknown;
  },
): ExtensionAPI {
  return new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") {
        return (tool: CapturedTool) => {
          tools.set(tool.name, tool);
        };
      }
      if (property === "sendMessage" && hooks?.sendMessage) {
        return hooks.sendMessage;
      }
      if (property === "on" && hooks?.on) {
        return hooks.on;
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type ParsedFacadeInput = { ok: true; value: unknown } | { ok: false; error: string };

function parseFacadeInput(input: string): ParsedFacadeInput {
  try {
    return { ok: true, value: JSON.parse(input) as unknown };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function renderParams(params: Record<string, unknown>): Record<string, unknown> {
  const { op: _op, input, ...common } = params;
  if (typeof input !== "string" || !input) return common;
  const parsed = parseFacadeInput(input);
  return parsed.ok && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
    ? { ...(parsed.value as Record<string, unknown>), ...common }
    : common;
}

function getToolName(op: unknown): string {
  return op === "result"
    ? "get_subagent_result"
    : op === "steer"
      ? "steer_subagent"
      : op === "reply"
        ? ""
        : "Agent";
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

function resolveResearcherTools(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  try {
    return validateResearcherTools(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[pi-subagents-lean] ignoring invalid researcherTools; using the packaged researcher agent: ${message}`);
    return undefined;
  }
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

function resolveRunnerWorkspacePath(cwd: unknown): { worktreeRoot: string; commonDir: string } {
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
  return {
    worktreeRoot: realpathSync(dir),
    commonDir: realpathSync(resolve(gitDir, "..", "..")),
  };
}

export function validateRunnerWorkspace(cwd: unknown): string {
  resolveRunnerWorkspacePath(cwd);
  return cwd as string;
}

function validateRunnerInvocationOptions(params: Record<string, unknown>): void {
  if (params.isolation !== undefined && params.isolation !== "off") {
    throw new Error(
      'runner rejects isolation because it can move execution out of the caller-supplied linked worktree; ' +
      'omit isolation or pass "off" so execution, gate, and lease stay in that worktree.',
    );
  }
  if (params.schedule !== undefined) {
    throw new Error(
      "runner rejects schedule because delayed execution is incompatible with the worktree lease and immediate gate; " +
      "omit schedule and dispatch the runner now.",
    );
  }
}

async function runGit(cwd: string, args: string[], signal?: AbortSignal, context?: string): Promise<string> {
  const result = await runCommandBoundary("git", args, { cwd, signal });
  const label = `${context ? `${context}: ` : ""}git ${args.join(" ")} failed in ${cwd}`;
  if (result.error) throw new Error(`${label}: ${result.error}`);
  if (result.aborted) throw new Error(`${label}: aborted`);
  if (result.signal !== null) throw new Error(`${label}: signal ${result.signal}`);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit ${result.code}`;
    throw new Error(`${label}: ${detail}`);
  }
  const output = result.stdout.trim();
  if (!output) throw new Error(`${label}: empty output`);
  return output;
}

export async function resolveGitWorkspace(
  cwd: string,
  signal?: AbortSignal,
): Promise<{ worktreeRoot: string; commonDir: string }> {
  const common = await runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal);
  const root = await runGit(cwd, ["rev-parse", "--show-toplevel"], signal);
  return {
    commonDir: realpathSync(resolve(cwd, common)),
    worktreeRoot: realpathSync(resolve(cwd, root)),
  };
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
// (always foreground). Override in pi-subagents-lean.json in the Pi agent directory:
// {"maxActiveWorkers": 2, "maxActiveReviewers": 1} (reload Pi to apply).
// Active background runs are tracked by agent id and released on their
// completion notification or a result lookup; caps are enforced here, not
// by prompt. Fresh context; a worker may be resumed once, reviewers stay fresh.
export interface RunnerGateConfig {
  defaults: string[];
  checks: Record<string, string>;
}

export interface SubagentsLeanConfig {
  maxActiveWorkers?: number;
  maxActiveReviewers?: number;
  maxSubagentSpawnsPerRun?: number;
  researcherTools?: string[];
  contactTimeoutMinutes?: number;
  gateTimeoutMinutes?: number;
  runnerGates?: Record<string, RunnerGateConfig>;
}

export interface SelectedRunnerCheck {
  name: string;
  command: string;
}

export interface RunnerWorktreeLease {
  readonly root: string;
  release(): void;
}

export interface RunnerWorktreeReservations {
  reserve(root: string): RunnerWorktreeLease | undefined;
  releaseAll(): void;
}

export function createRunnerWorktreeReservations(): RunnerWorktreeReservations {
  const busy = new Map<string, symbol>();
  return {
    reserve(root: string) {
      const key = realpathSync(root);
      if (busy.has(key)) return undefined;
      const token = Symbol(key);
      busy.set(key, token);
      let released = false;
      return {
        root: key,
        release() {
          if (released) return;
          released = true;
          if (busy.get(key) === token) busy.delete(key);
        },
      };
    },
    releaseAll() {
      busy.clear();
    },
  };
}

function clampCap(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? Math.floor(value) : NaN;
  return Number.isFinite(n) && n >= 1 && n <= 16 ? n : fallback;
}

export function resolveContactTimeoutMinutes(
  config: Pick<SubagentsLeanConfig, "contactTimeoutMinutes"> = {},
): number {
  const value = config.contactTimeoutMinutes;
  if (value === undefined) return DEFAULT_CONTACT_TIMEOUT_MINUTES;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  console.warn(
    `[pi-subagents-lean] invalid contactTimeoutMinutes ${JSON.stringify(value)}; ` +
    `falling back to ${DEFAULT_CONTACT_TIMEOUT_MINUTES}.`,
  );
  return DEFAULT_CONTACT_TIMEOUT_MINUTES;
}

export function resolveMaxSubagentSpawnsPerRun(
  config: Pick<SubagentsLeanConfig, "maxSubagentSpawnsPerRun"> = {},
): number {
  const value = config.maxSubagentSpawnsPerRun;
  if (value === undefined) return DEFAULT_MAX_SUBAGENT_SPAWNS_PER_RUN;
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  console.warn(
    `[pi-subagents-lean] invalid maxSubagentSpawnsPerRun ${JSON.stringify(value)}; ` +
    `falling back to ${DEFAULT_MAX_SUBAGENT_SPAWNS_PER_RUN}.`,
  );
  return DEFAULT_MAX_SUBAGENT_SPAWNS_PER_RUN;
}

export function resolveGateTimeoutMinutes(
  config: Pick<SubagentsLeanConfig, "gateTimeoutMinutes"> = {},
): number {
  const value = config.gateTimeoutMinutes;
  if (value === undefined) return DEFAULT_GATE_TIMEOUT_MINUTES;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  console.warn(
    `[pi-subagents-lean] invalid gateTimeoutMinutes ${JSON.stringify(value)}; ` +
    `falling back to ${DEFAULT_GATE_TIMEOUT_MINUTES}.`,
  );
  return DEFAULT_GATE_TIMEOUT_MINUTES;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function resolveRunnerGatePolicy(
  config: SubagentsLeanConfig,
  configPath: string,
  commonDir: string,
  configError?: string,
): { defaults: string[]; checks: Record<string, string> } | undefined {
  if (configError) {
    throw new Error(`invalid runner gate policy: malformed config ${configPath}: ${configError}`);
  }
  const gates = config.runnerGates;
  if (gates === undefined) return undefined;
  if (!isPlainObject(gates)) {
    throw new Error(`invalid runner gate policy in ${configPath}: runnerGates must be an object keyed by canonical Git common directory.`);
  }
  const raw = gates[commonDir];
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(`invalid runner gate policy for ${commonDir} in ${configPath}: expected { defaults, checks }.`);
  }
  if (!Array.isArray(raw.defaults)) {
    throw new Error(`invalid runner gate policy for ${commonDir} in ${configPath}: defaults must be an array of check names.`);
  }
  const defaults: string[] = [];
  for (const entry of raw.defaults) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`invalid runner gate policy for ${commonDir} in ${configPath}: default check names must be non-empty strings.`);
    }
    if (!defaults.includes(entry)) defaults.push(entry);
  }
  if (!isPlainObject(raw.checks)) {
    throw new Error(`invalid runner gate policy for ${commonDir} in ${configPath}: checks must be an object mapping names to commands.`);
  }
  const checks: Record<string, string> = {};
  for (const [name, command] of Object.entries(raw.checks)) {
    if (!name.trim() || typeof command !== "string" || !command.trim()) {
      throw new Error(`invalid runner gate policy for ${commonDir} in ${configPath}: check ${JSON.stringify(name)} must have a non-empty command string.`);
    }
    checks[name] = command;
  }
  for (const name of defaults) {
    if (!(name in checks)) {
      throw new Error(`invalid runner gate policy for ${commonDir} in ${configPath}: default check ${JSON.stringify(name)} is missing from checks.`);
    }
  }
  return { defaults, checks };
}

export function selectRunnerGateChecks(
  policy: { defaults: string[]; checks: Record<string, string> } | undefined,
  requested: unknown,
  configPath: string,
  commonDir: string,
): SelectedRunnerCheck[] {
  const additions: string[] = [];
  if (requested !== undefined) {
    if (!Array.isArray(requested)) {
      throw new Error(`subagent checks must be an array of named checks from ${configPath}.`);
    }
    for (const entry of requested) {
      if (typeof entry !== "string" || !entry.trim()) {
        throw new Error(`subagent checks entries must be non-empty check names from ${configPath}.`);
      }
      const name = entry.trim();
      if (!additions.includes(name)) additions.push(name);
    }
  }
  if (!policy && additions.length > 0) {
    throw new Error(
      `unknown runner checks ${additions.map((name) => JSON.stringify(name)).join(", ")}: ` +
      `no runnerGates policy for ${commonDir} in ${configPath}.`,
    );
  }
  const names = [...(policy?.defaults ?? [])];
  for (const name of additions) {
    if (!policy || !(name in policy.checks)) {
      throw new Error(
        `unknown runner check ${JSON.stringify(name)} for ${commonDir}; configure it in runnerGates checks in ${configPath}.`,
      );
    }
    if (!names.includes(name)) names.push(name);
  }
  return names.map((name) => ({ name, command: policy!.checks[name] }));
}

export async function resolveRunnerGate(
  cwd: string,
  options: {
    config: SubagentsLeanConfig;
    configPath: string;
    configError?: string;
    requestedChecks?: unknown;
    signal?: AbortSignal;
  },
): Promise<{ worktreeRoot: string; commonDir: string; selected: SelectedRunnerCheck[] }> {
  const workspace = await resolveGitWorkspace(cwd, options.signal);
  const policy = resolveRunnerGatePolicy(options.config, options.configPath, workspace.commonDir, options.configError);
  const selected = selectRunnerGateChecks(policy, options.requestedChecks, options.configPath, workspace.commonDir);
  return { ...workspace, selected };
}

export const RUNNER_GATE_ENTRY_TYPE = "pi-strict-subagents:runner-gate";
const MAX_GATE_OUTPUT_CHARS = 1200;

export interface RunnerGateCheckEvidence {
  name: string;
  verdict: "passed" | "failed" | "timeout" | "killed" | "aborted" | "error" | "not-run";
  exitCode: number | null;
  signal: string | null;
  killed: boolean;
  timedOut: boolean;
  interrupted: boolean;
  durationMs: number;
}

export interface RunnerGateIndexEvidence {
  baseline: string | null;
  final: string | null;
  unchanged: boolean;
  conclusion: "unchanged" | "changed" | "unavailable" | "unverified";
}

export interface RunnerGateEvidence {
  verdict: "passed" | "failed" | "unverified";
  checks: string[];
  worktreeRoot: string;
  startedAt: number;
  completedAt: number | null;
  durationMs: number;
  index: RunnerGateIndexEvidence;
  results: RunnerGateCheckEvidence[];
}

interface GateOutcome {
  evidence: RunnerGateEvidence;
  diagnostic: string;
}

type UpstreamGateState = {
  agentId?: string;
  placeholder: string;
  callId: string;
  selected: SelectedRunnerCheck[];
  worktreeRoot: string;
  baseline: string;
  timeoutMs: number;
  signal?: AbortSignal;
  sessionSignal?: AbortSignal;
  lease: RunnerWorktreeLease;
  startedAt: number;
  requestedName?: string;
  gateStarted: boolean;
  gatePromise?: Promise<GateOutcome>;
  final?: GateOutcome;
  donePromise: Promise<GateOutcome>;
  resolveDone: (outcome: GateOutcome) => void;
};

function createDeferredGateOutcome(): { donePromise: Promise<GateOutcome>; resolveDone: (outcome: GateOutcome) => void } {
  let resolveDone!: (outcome: GateOutcome) => void;
  const donePromise = new Promise<GateOutcome>((resolve) => { resolveDone = resolve; });
  return { donePromise, resolveDone };
}

function pendingGateEvidence(
  selected: SelectedRunnerCheck[],
  worktreeRoot: string,
  baseline: string,
  startedAt: number,
): RunnerGateEvidence {
  return {
    verdict: "unverified",
    checks: selected.map((entry) => entry.name),
    worktreeRoot,
    startedAt,
    completedAt: null,
    durationMs: 0,
    index: { baseline, final: null, unchanged: false, conclusion: "unverified" },
    results: selected.map((entry) => ({
      name: entry.name,
      verdict: "not-run",
      exitCode: null,
      signal: null,
      killed: false,
      timedOut: false,
      interrupted: false,
      durationMs: 0,
    })),
  };
}

function boundGateText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_GATE_OUTPUT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_GATE_OUTPUT_CHARS)}…`;
}

function gateShellInvocation(command: string): { command: string; args: string[] } {
  if (process.platform === "win32") {
    return { command: "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return { command: "/bin/sh", args: ["-c", `${command}\nstatus=$?\nexit $status`] };
}

async function readGitTreeHash(
  cwd: string,
  signal: AbortSignal | undefined,
  context: string,
): Promise<string> {
  return runGit(cwd, ["write-tree"], signal, context);
}

function gateSummary(evidence: RunnerGateEvidence, diagnostic = ""): string {
  const indexText = evidence.index.conclusion === "unchanged"
    ? "staged index unchanged"
    : evidence.index.conclusion === "changed"
      ? "staged index changed"
      : evidence.index.conclusion === "unavailable"
        ? "staged index unverifiable"
        : "staged index unverified";
  const checkText = evidence.checks.length === 0
    ? "no named checks selected"
    : evidence.checks.join(", ");
  const lines = [`Runner gate: ${evidence.verdict} (${checkText}; ${indexText}).`];
  for (const result of evidence.results) {
    const flags = [
      result.exitCode === null ? "no exit code" : `exit ${result.exitCode}`,
      result.killed ? "killed" : "",
      result.timedOut ? "timed out" : "",
      result.interrupted ? "interrupted" : "",
    ].filter(Boolean).join(", ");
    lines.push(`- ${result.name}: ${result.verdict}${flags ? ` (${flags})` : ""}`);
  }
  const bounded = boundGateText(diagnostic);
  if (bounded && evidence.verdict === "failed") lines.push(bounded);
  return lines.join("\n");
}

function gateFailureMessage(evidence: RunnerGateEvidence): string {
  const failures = evidence.results
    .filter((result) => result.verdict !== "passed" && result.verdict !== "not-run")
    .map((result) => `${result.name} ${result.verdict}`);
  if (evidence.index.conclusion === "changed") failures.push("staged index changed");
  if (evidence.index.conclusion === "unavailable") failures.push("staged index unverifiable");
  return failures.length > 0 ? `runner gate failed: ${failures.join(", ")}` : "runner gate failed";
}

function appendTextContent(content: unknown, text: string): Array<{ type: string; text: string }> {
  const blocks: any[] = Array.isArray(content)
    ? content.map((entry) => ({ ...(entry as Record<string, unknown>) }))
    : content === undefined || content === null
      ? []
      : [{ type: "text", text: String(content) }];
  if (blocks.length > 0 && blocks[blocks.length - 1]?.type === "text") {
    blocks[blocks.length - 1] = {
      ...blocks[blocks.length - 1],
      text: `${blocks[blocks.length - 1].text}\n\n${text}`,
    };
  } else {
    blocks.push({ type: "text", text });
  }
  return blocks;
}

function childResultFailed(rawResult: any): boolean {
  if (!rawResult) return true;
  if (rawResult.isError === true) return true;
  const status = rawResult.details?.status;
  return typeof status === "string" && ["error", "aborted", "stopped", "failed", "timeout", "killed"].includes(status.toLowerCase());
}

function applyGateOutcome(rawResult: any, outcome: GateOutcome): any {
  const evidence = outcome.evidence;
  const gateFailed = evidence.verdict === "failed";
  const childFailed = childResultFailed(rawResult);
  const details: Record<string, any> = { ...(rawResult?.details ?? {}), gate: evidence };
  if (gateFailed) {
    details.status = "error";
    if (!details.error) details.error = gateFailureMessage(evidence);
  } else if (childFailed && details.status === undefined) {
    details.status = "error";
  }
  const result: Record<string, any> = {
    ...(rawResult ?? {}),
    content: appendTextContent(rawResult?.content, gateSummary(evidence, outcome.diagnostic)),
    details,
  };
  if (gateFailed || childFailed) result.isError = true;
  else if (rawResult?.isError !== undefined) result.isError = rawResult.isError;
  return result;
}

async function evaluateRunnerGate(
  options: {
    selected: SelectedRunnerCheck[];
    worktreeRoot: string;
    baseline: string;
    timeoutMs: number;
    signal?: AbortSignal;
    sessionSignal?: AbortSignal;
    shutdownSignal?: AbortSignal;
  },
): Promise<GateOutcome> {
  const startedAt = Date.now();
  const gateController = new AbortController();
  let interruptedByParent = false;
  const sources = [options.signal, options.sessionSignal, options.shutdownSignal].filter(Boolean) as AbortSignal[];
  const abortFromParent = () => {
    interruptedByParent = true;
    gateController.abort();
  };
  for (const source of sources) {
    if (source.aborted) abortFromParent();
    else source.addEventListener("abort", abortFromParent, { once: true });
  }
  const cleanupSources = () => {
    for (const source of sources) source.removeEventListener("abort", abortFromParent);
  };

  const index: RunnerGateIndexEvidence = {
    baseline: options.baseline,
    final: null,
    unchanged: false,
    conclusion: "unverified",
  };
  const compareIndex = async () => {
    if (index.conclusion === "changed" || index.conclusion === "unavailable") return;
    try {
      const hash = await readGitTreeHash(options.worktreeRoot, gateController.signal, "runner gate index");
      index.final = hash;
      index.unchanged = hash === options.baseline;
      index.conclusion = hash === options.baseline ? "unchanged" : "changed";
    } catch {
      index.unchanged = false;
      index.conclusion = "unavailable";
    }
  };

  const results: RunnerGateCheckEvidence[] = [];
  let diagnostic = "";
  const appendDiagnostic = (entry: string) => {
    if (!entry) return;
    const next = diagnostic ? `${diagnostic}\n${entry}` : entry;
    diagnostic = next.length > MAX_GATE_OUTPUT_CHARS
      ? next.slice(0, MAX_GATE_OUTPUT_CHARS)
      : next;
  };

  await compareIndex();
  let stopRemaining = interruptedByParent;
  try {
    for (const check of options.selected) {
      if (stopRemaining || interruptedByParent) {
        results.push({
          name: check.name,
          verdict: "aborted",
          exitCode: null,
          signal: null,
          killed: false,
          timedOut: false,
          interrupted: true,
          durationMs: 0,
        });
        continue;
      }
      const checkStarted = Date.now();
      let resultRecord: RunnerGateCheckEvidence;
      try {
        const invocation = gateShellInvocation(check.command);
        const raw = await runCommandBoundary(invocation.command, invocation.args, {
          cwd: options.worktreeRoot,
          timeoutMs: options.timeoutMs,
          signal: gateController.signal,
        });
        const timedOut = raw.timedOut;
        const interrupted = !timedOut && (interruptedByParent || raw.aborted || gateController.signal.aborted);
        const signalName = raw.signal;
        const killed = timedOut || raw.aborted || signalName !== null;
        const exitCode = raw.code;
        let verdict: RunnerGateCheckEvidence["verdict"];
        if (timedOut) verdict = "timeout";
        else if (interrupted) verdict = "aborted";
        else if (signalName !== null) verdict = "killed";
        else if (raw.error) verdict = "error";
        else if (exitCode === 0) verdict = "passed";
        else if (exitCode === null) verdict = "error";
        else verdict = "failed";
        resultRecord = {
          name: check.name,
          verdict,
          exitCode,
          signal: signalName,
          killed,
          timedOut,
          interrupted,
          durationMs: Date.now() - checkStarted,
        };
        const boundStream = (value: unknown) => {
          const text = String(value ?? "").trim();
          return text.length > 600 ? `${text.slice(0, 600)}…` : text;
        };
        const output = [boundStream(raw.stdout), boundStream(raw.stderr)]
          .filter(Boolean)
          .join("\n");
        if (output) appendDiagnostic(`${check.name}: ${output}`);
        if (raw.error) appendDiagnostic(`${check.name}: ${raw.error}`);
        if (verdict === "timeout") appendDiagnostic(`${check.name}: timed out`);
        if (interrupted) appendDiagnostic(`${check.name}: interrupted`);
      } catch (error) {
        const interrupted = interruptedByParent || gateController.signal.aborted;
        const message = error instanceof Error ? error.message : String(error);
        resultRecord = {
          name: check.name,
          verdict: interrupted ? "aborted" : "error",
          exitCode: null,
          signal: null,
          killed: false,
          timedOut: false,
          interrupted,
          durationMs: Date.now() - checkStarted,
        };
        appendDiagnostic(`${check.name}: ${message}`);
      }
      results.push(resultRecord);
      if (resultRecord.timedOut || resultRecord.interrupted) stopRemaining = true;
      await compareIndex();
    }
  } finally {
    cleanupSources();
  }

  const indexFailed = index.conclusion === "changed" || index.conclusion === "unavailable";
  const checksFailed = results.some((entry) => entry.verdict !== "passed");
  const verdict: RunnerGateEvidence["verdict"] = indexFailed || checksFailed
    ? "failed"
    : options.selected.length === 0
      ? "unverified"
      : "passed";
  const completedAt = Date.now();
  return {
    evidence: {
      verdict,
      checks: options.selected.map((entry) => entry.name),
      worktreeRoot: options.worktreeRoot,
      startedAt,
      completedAt,
      durationMs: completedAt - startedAt,
      index,
      results,
    },
    diagnostic,
  };
}

const RUNNER_GATE_CHECK_VERDICTS = new Set(["passed", "failed", "timeout", "killed", "aborted", "error", "not-run"]);
const RUNNER_GATE_INDEX_CONCLUSIONS = new Set(["unchanged", "changed", "unavailable", "unverified"]);

function unverifiedRunnerGateEvidence(): RunnerGateEvidence {
  return {
    verdict: "unverified",
    checks: [],
    worktreeRoot: "",
    startedAt: 0,
    completedAt: null,
    durationMs: 0,
    index: { baseline: null, final: null, unchanged: false, conclusion: "unverified" },
    results: [],
  };
}

function normalizeStoredRunnerGateEvidence(raw: unknown): RunnerGateEvidence | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const verdict = value.verdict;
  if (verdict !== "passed" && verdict !== "failed" && verdict !== "unverified") return undefined;
  if (!Array.isArray(value.checks) || !value.checks.every((name) => typeof name === "string")) return undefined;
  if (typeof value.worktreeRoot !== "string") return undefined;
  const finite = (entry: unknown): entry is number => typeof entry === "number" && Number.isFinite(entry);
  if (!finite(value.startedAt) || value.startedAt < 0) return undefined;
  if (value.completedAt !== null && (!finite(value.completedAt) || value.completedAt < 0)) return undefined;
  if (!finite(value.durationMs) || value.durationMs < 0) return undefined;
  if (!value.index || typeof value.index !== "object" || Array.isArray(value.index)) return undefined;
  const index = value.index as Record<string, unknown>;
  if (index.baseline !== null && typeof index.baseline !== "string") return undefined;
  if (index.final !== null && typeof index.final !== "string") return undefined;
  if (typeof index.unchanged !== "boolean") return undefined;
  if (typeof index.conclusion !== "string" || !RUNNER_GATE_INDEX_CONCLUSIONS.has(index.conclusion)) return undefined;
  if (!Array.isArray(value.results)) return undefined;
  const results: RunnerGateCheckEvidence[] = [];
  for (const entry of value.results) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const check = entry as Record<string, unknown>;
    if (typeof check.name !== "string") return undefined;
    if (typeof check.verdict !== "string" || !RUNNER_GATE_CHECK_VERDICTS.has(check.verdict)) return undefined;
    if (check.exitCode !== null && !finite(check.exitCode)) return undefined;
    if (check.signal !== null && typeof check.signal !== "string") return undefined;
    if (typeof check.killed !== "boolean" || typeof check.timedOut !== "boolean" || typeof check.interrupted !== "boolean") {
      return undefined;
    }
    if (!finite(check.durationMs) || check.durationMs < 0) return undefined;
    results.push({
      name: check.name,
      verdict: check.verdict as RunnerGateCheckEvidence["verdict"],
      exitCode: check.exitCode as number | null,
      signal: check.signal as string | null,
      killed: check.killed,
      timedOut: check.timedOut,
      interrupted: check.interrupted,
      durationMs: check.durationMs,
    });
  }
  const checks = [...(value.checks as string[])];
  const normalized: RunnerGateEvidence = {
    verdict,
    checks,
    worktreeRoot: value.worktreeRoot,
    startedAt: value.startedAt,
    completedAt: value.completedAt as number | null,
    durationMs: value.durationMs,
    index: {
      baseline: index.baseline as string | null,
      final: index.final as string | null,
      unchanged: index.unchanged,
      conclusion: index.conclusion as RunnerGateIndexEvidence["conclusion"],
    },
    results,
  };
  if (verdict === "passed") {
    if (normalized.completedAt === null) return undefined;
    if (checks.length === 0 || results.length !== checks.length) return undefined;
    if (normalized.index.conclusion !== "unchanged" || !normalized.index.unchanged || normalized.index.baseline === null
      || normalized.index.final !== normalized.index.baseline) return undefined;
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i];
      if (result.name !== checks[i] || result.verdict !== "passed" || result.exitCode !== 0
        || result.signal !== null || result.killed || result.timedOut || result.interrupted) return undefined;
    }
  }
  if (verdict === "failed" && normalized.completedAt === null) return undefined;
  if (verdict === "unverified" || results.some((result) => result.interrupted || result.verdict === "aborted")) {
    return { ...normalized, verdict: "unverified" };
  }
  return normalized;
}

function configFilePath(): string {
  return join(getAgentDir(), "pi-subagents-lean.json");
}

function loadConfig(target: string = configFilePath()): { config: SubagentsLeanConfig; error?: string } {
  try {
    const parsed = JSON.parse(readFileSync(target, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { config: parsed as SubagentsLeanConfig };
    }
    console.warn(`[pi-subagents-lean] ignoring malformed config ${target}; using defaults.`);
    return { config: {}, error: "expected a JSON object" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[pi-subagents-lean] ignoring malformed config ${target}: ${message}; using defaults.`);
      return { config: {}, error: message };
    }
  }
  return { config: {} };
}

export function createSubagentsFacade(
  upstream: UpstreamExtension = subagents,
  config?: SubagentsLeanConfig,
): (pi: ExtensionAPI) => void {
  const configPath = configFilePath();
  const loaded = config === undefined ? loadConfig(configPath) : { config };
  const configError = loaded.error;
  const resolvedConfig = loaded.config;
  const maxActiveWorkers = clampCap(resolvedConfig.maxActiveWorkers, 2);
  const maxActiveReviewers = clampCap(resolvedConfig.maxActiveReviewers, 1);
  const contactTimeoutMs = resolveContactTimeoutMinutes(resolvedConfig) * 60_000;
  const maxSubagentSpawnsPerRun = resolveMaxSubagentSpawnsPerRun(resolvedConfig);
  const gateTimeoutMinutes = resolveGateTimeoutMinutes(resolvedConfig);
  const researcherTools = resolveResearcherTools(resolvedConfig.researcherTools);
  if (researcherTools && JSON.stringify(researcherTools) !== JSON.stringify(DEFAULT_RESEARCHER_TOOLS)) {
    try {
      materializeResearcherAgent(researcherTools);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[pi-subagents-lean] cannot generate researcher agent at ${researcherAgentTarget()}; ` +
        `using the packaged researcher agent: ${message}`,
      );
    }
  } else {
    removeGeneratedResearcherAgent();
  }
  return (pi: ExtensionAPI): void => {
    const tools = new Map<string, CapturedTool>();
    let upstreamSendMessage: ((message: any, options?: any) => void) | undefined;
    let upstreamBeforeSettle: ((event: any, ctx: any, handler: (e: any, c: any) => any) => any) | undefined;
    const upstreamPi = capturePi(pi, tools, {
      sendMessage(message, options) {
        if (upstreamSendMessage) return upstreamSendMessage(message, options);
        (pi as any).sendMessage?.(message, options);
      },
      on(event, handler) {
        if (event === "agent_before_settle") {
          return (pi as any).on(event, async (e: any, c: any) => {
            if (upstreamBeforeSettle) return upstreamBeforeSettle(e, c, handler);
            return handler(e, c);
          });
        }
        return (pi as any).on(event, handler);
      },
    });
    upstream(upstreamPi);
    // Child sessions re-run the extension with upstream active in child context:
    // upstream intentionally registers nothing there, so only the child tool is added.
    if (tools.size === 0) {
      registerContactSupervisorTool(pi);
      return;
    }
    const active = new Map<string, string>(); // agent id (or placeholder) -> subagent_type
    const resumed = new Set<string>(); // worker agent ids already resumed once
    const knownAgents = new Set<string>();
    const settledContacts = new Map<string, string>();
    const worktreeReservations = createRunnerWorktreeReservations();
    const runnerLeases = new Map<string, RunnerWorktreeLease>();
    const releaseRunnerLease = (key: string) => {
      const lease = runnerLeases.get(key);
      if (!lease) return;
      runnerLeases.delete(key);
      lease.release();
    };
    let sessionAbort = new AbortController();
    const runnerRuns = new Map<string, UpstreamGateState>();
    const terminalEvents = new Map<string, unknown>();
    const heldNotifications: Array<{ message: any; options: any; delivered: boolean }> = [];
    const consumedNotificationIds = new Set<string>();
    const persistRunnerGate = (agentId: string, callId: string, outcome: GateOutcome) => {
      try {
        if (typeof (pi as any).appendEntry === "function") {
          (pi as any).appendEntry(RUNNER_GATE_ENTRY_TYPE, {
            agentId,
            callId,
            ...outcome.evidence,
          });
        }
      } catch { /* stale session */ }
    };
    const ensureRunnerGate = (state: UpstreamGateState): Promise<GateOutcome> => {
      if (state.gatePromise) return state.gatePromise;
      state.gateStarted = true;
      state.gatePromise = (async () => {
        let outcome: GateOutcome;
        try {
          outcome = await evaluateRunnerGate({
            selected: state.selected,
            worktreeRoot: state.worktreeRoot,
            baseline: state.baseline,
            timeoutMs: state.timeoutMs,
            signal: state.signal,
            sessionSignal: state.sessionSignal,
            shutdownSignal: sessionAbort.signal,
          });
        } catch (error) {
          const now = Date.now();
          outcome = {
            evidence: {
              verdict: "failed",
              checks: state.selected.map((entry) => entry.name),
              worktreeRoot: state.worktreeRoot,
              startedAt: now,
              completedAt: now,
              durationMs: 0,
              index: { baseline: state.baseline, final: null, unchanged: false, conclusion: "unavailable" },
              results: state.selected.map((entry) => ({
                name: entry.name,
                verdict: "error",
                exitCode: null,
                signal: null,
                killed: false,
                timedOut: false,
                interrupted: false,
                durationMs: 0,
              })),
            },
            diagnostic: error instanceof Error ? error.message : String(error),
          };
        }
        state.final = outcome;
        state.lease.release();
        runnerLeases.delete(state.placeholder);
        if (state.agentId) {
          runnerLeases.delete(state.agentId);
          persistRunnerGate(state.agentId, state.callId, outcome);
        }
        state.resolveDone(outcome);
        return outcome;
      })();
      return state.gatePromise;
    };
    const waitForRunnerGates = async () => {
      while (true) {
        const pending = [...runnerRuns.values()].filter((state) => !state.final);
        if (pending.length === 0) return;
        await Promise.all(pending.map((state) => state.donePromise));
      }
    };
    const notificationIds = (details: any): string[] => {
      if (!details || typeof details !== "object") return [];
      const ids: string[] = [];
      const push = (entry: any) => {
        if (entry && typeof entry.id === "string" && !ids.includes(entry.id)) ids.push(entry.id);
      };
      push(details);
      if (Array.isArray(details.others)) for (const entry of details.others) push(entry);
      return ids;
    };
    const suppressNotification = (agentId: string | undefined) => {
      if (agentId) consumedNotificationIds.add(agentId);
    };
    const findRunnerStateByRef = (ref: string, context: unknown): UpstreamGateState | undefined => {
      const direct = runnerRuns.get(ref);
      if (direct) return direct;
      const wanted = ref.toLowerCase();
      for (const state of runnerRuns.values()) {
        if (state.requestedName && state.requestedName.toLowerCase() === wanted) return state;
      }
      try {
        const entries = (context as any)?.sessionManager?.getBranch?.() ?? [];
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const entry = entries[index];
          if (entry?.type !== "custom" || entry.customType !== "subagents:record" || !entry.data) continue;
          const data = entry.data;
          if (data.id === ref) return runnerRuns.get(data.id);
          const handle = typeof data.handle === "string" ? data.handle.toLowerCase() : undefined;
          const alias = typeof data.alias === "string" ? data.alias.toLowerCase() : undefined;
          if (handle === wanted || alias === wanted) {
            const found = runnerRuns.get(data.id);
            if (found) return found;
          }
        }
      } catch { /* no active branch */ }
      return undefined;
    };
    const readBranchEntries = (context: unknown): any[] => {
      try {
        const entries = (context as any)?.sessionManager?.getBranch?.();
        return Array.isArray(entries) ? entries : [];
      } catch {
        return [];
      }
    };
    const resolveBranchAgentId = (ref: string, context: unknown): string | undefined => {
      const wanted = ref.toLowerCase();
      const entries = readBranchEntries(context);
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry?.type !== "custom" || entry.customType !== "subagents:record" || !entry.data) continue;
        const data = entry.data;
        if (data.id === ref) return typeof data.id === "string" ? data.id : undefined;
        const handle = typeof data.handle === "string" ? data.handle.toLowerCase() : undefined;
        const alias = typeof data.alias === "string" ? data.alias.toLowerCase() : undefined;
        if (handle === wanted || alias === wanted) return typeof data.id === "string" ? data.id : undefined;
      }
      return undefined;
    };
    const recoverRunnerGate = (
      requested: string,
      resolvedId: string | undefined,
      context: unknown,
    ): GateOutcome | undefined => {
      const records: any[] = [];
      const gates: any[] = [];
      for (const entry of readBranchEntries(context)) {
        if (entry?.type !== "custom" || !entry.data) continue;
        if (entry.customType === "subagents:record") records.push(entry.data);
        else if (entry.customType === RUNNER_GATE_ENTRY_TYPE) gates.push(entry.data);
      }
      const wanted = requested.toLowerCase();
      let agentId = resolvedId;
      if (!agentId) {
        for (let index = records.length - 1; index >= 0; index -= 1) {
          if (records[index]?.id === requested) { agentId = requested; break; }
        }
      }
      if (!agentId) {
        for (let index = gates.length - 1; index >= 0; index -= 1) {
          if (gates[index]?.agentId === requested) { agentId = requested; break; }
        }
      }
      if (!agentId) {
        for (let index = records.length - 1; index >= 0; index -= 1) {
          const record = records[index];
          const handle = typeof record?.handle === "string" ? record.handle.toLowerCase() : undefined;
          const alias = typeof record?.alias === "string" ? record.alias.toLowerCase() : undefined;
          if (handle === wanted || alias === wanted) { agentId = record.id; break; }
        }
      }
      if (!agentId) return undefined;
      for (let index = gates.length - 1; index >= 0; index -= 1) {
        const gate = gates[index];
        if (gate?.agentId !== agentId) continue;
        const evidence = normalizeStoredRunnerGateEvidence(gate);
        return { evidence: evidence ?? unverifiedRunnerGateEvidence(), diagnostic: "" };
      }
      const record = [...records].reverse().find((entry) => entry?.id === agentId);
      if (record?.type === "runner") {
        return { evidence: unverifiedRunnerGateEvidence(), diagnostic: "" };
      }
      return undefined;
    };
    const filterNotificationDetails = (details: any): any => {
      if (!details || typeof details !== "object") return details;
      const all = [details, ...(Array.isArray(details.others) ? details.others : [])];
      const kept = all.filter((entry) => !(entry && typeof entry.id === "string" && consumedNotificationIds.has(entry.id)));
      if (kept.length === all.length) return details;
      if (kept.length === 0) return undefined;
      const [first, ...rest] = kept;
      const next = { ...first };
      if (rest.length > 0) next.others = rest;
      else delete next.others;
      return next;
    };
    const decorateNotificationPayload = (content: any, details: any): { content: any; details: any } => {
      if (!details || typeof details !== "object") return { content, details };
      const all = [details, ...(Array.isArray(details.others) ? details.others : [])];
      const outcomes = new Map<string, GateOutcome>();
      for (const entry of all) {
        if (!entry || typeof entry.id !== "string") continue;
        const state = runnerRuns.get(entry.id);
        if (state?.final) outcomes.set(entry.id, state.final);
      }
      if (outcomes.size === 0) return { content, details };
      const decorateOne = (entry: any) => {
        const outcome = entry && typeof entry.id === "string" ? outcomes.get(entry.id) : undefined;
        if (!outcome) return entry;
        const next = { ...entry, gate: outcome.evidence };
        if (outcome.evidence.verdict === "failed") {
          next.status = "error";
          if (!next.error) next.error = gateFailureMessage(outcome.evidence);
        }
        return next;
      };
      const nextDetails: any = decorateOne(details);
      if (Array.isArray(details.others)) {
        const others = details.others.map(decorateOne);
        if (others.length > 0) nextDetails.others = others;
        else delete nextDetails.others;
      }
      let nextContent = content;
      if (typeof content === "string") {
        const gateLines: string[] = [];
        for (const entry of all) {
          if (!entry || typeof entry.id !== "string") continue;
          const outcome = outcomes.get(entry.id);
          if (!outcome) continue;
          gateLines.push(`Runner gate ${entry.id}: ${gateSummary(outcome.evidence, outcome.diagnostic)}`);
        }
        if (gateLines.length > 0) nextContent = `${content}\n\n${gateLines.join("\n\n")}`;
      }
      return { content: nextContent, details: nextDetails };
    };
    const deliverNotification = (entry: { message: any; options: any; delivered: boolean }) => {
      if (entry.delivered) return;
      entry.delivered = true;
      const index = heldNotifications.indexOf(entry);
      if (index >= 0) heldNotifications.splice(index, 1);
      const filtered = filterNotificationDetails(entry.message?.details);
      if (!filtered) return;
      const decorated = decorateNotificationPayload(entry.message?.content, filtered);
      (pi as any).sendMessage?.(
        { ...entry.message, content: markGeneratedMessageContent(decorated.content), details: decorated.details },
        entry.options,
      );
    };
    upstreamSendMessage = (message: any, options?: any) => {
      if (message?.customType !== "subagent-notification" || !message?.details) {
        (pi as any).sendMessage?.(message, options);
        return;
      }
      const ids = notificationIds(message.details);
      const states = ids
        .map((id) => runnerRuns.get(id))
        .filter((state): state is UpstreamGateState => Boolean(state));
      for (const state of states) {
        if (!state.final && !state.gateStarted) void ensureRunnerGate(state);
      }
      const pending = states.filter((state) => !state.final);
      const entry = { message, options, delivered: false };
      if (pending.length === 0) {
        deliverNotification(entry);
        return;
      }
      heldNotifications.push(entry);
      Promise.all(pending.map((state) => state.donePromise)).then(() => deliverNotification(entry));
    };
    upstreamBeforeSettle = async (event: any, ctx: any, handler: (e: any, c: any) => any) => {
      await waitForRunnerGates();
      let result = await handler(event, ctx);
      await waitForRunnerGates();
      if (result && Array.isArray(result.entries)) {
        const entries: any[] = [];
        for (const entry of result.entries) {
          if (entry?.type === "custom_message" && entry.customType === "subagent-notification") {
            const filtered = filterNotificationDetails(entry.details);
            if (!filtered) continue;
            const decorated = decorateNotificationPayload(entry.content, filtered);
            entries.push({
              ...entry,
              content: markGeneratedMessageContent(decorated.content),
              details: decorated.details,
            });
          } else {
            entries.push(entry);
          }
        }
        result = { ...result, entries };
      }
      return result;
    };
    let spawnCount = 0;
    const removeAgentListeners: Array<() => void> = [];
    const pendingContacts = new Map<string, {
      agentId: string;
      subagentType: string;
      resolve: (outcome: ContactOutcome) => void;
      timer: ReturnType<typeof setTimeout>;
      abortCleanup?: () => void;
    }>();
    const settlePending = (agentId: string, outcome: ContactOutcome) => {
      const pending = pendingContacts.get(agentId);
      if (!pending) return false;
      clearTimeout(pending.timer);
      pending.abortCleanup?.();
      pendingContacts.delete(agentId);
      settledContacts.set(
        agentId,
        outcome.status === "replied"
          ? "replied"
          : outcome.status === "blocked"
            ? outcome.reason
            : "error",
      );
      pending.resolve(outcome);
      return true;
    };
    const settleBlocked = (agentId: string, reason: string) => {
      settlePending(agentId, { status: "blocked", reason });
      active.delete(agentId);
    };
    const replyToPending = (agentId: string, message: string) => {
      if (pendingContacts.has(agentId)) {
        settlePending(agentId, { status: "replied", message });
        return {
          content: [{ type: "text" as const, text: `Reply delivered to ${agentId}.` }],
          details: { status: "replied", agentId },
        };
      }
      const settled = settledContacts.get(agentId);
      if (settled) {
        return {
          content: [{
            type: "text" as const,
            text: `Error: question for agent ${agentId} is already settled (${settled}).`,
          }],
          details: { status: "error", error: "already_settled", agentId },
        };
      }
      if (knownAgents.has(agentId) || active.has(agentId)) {
        return {
          content: [{ type: "text" as const, text: `Error: agent ${agentId} has no pending question.` }],
          details: { status: "error", error: "no_pending_question", agentId },
        };
      }
      return {
        content: [{ type: "text" as const, text: `Error: unknown agent "${agentId}".` }],
        details: { status: "error", error: "unknown_agent", agentId },
      };
    };
    const resolveContactTarget = (sessionName: string) => {
      for (const [agentId, subagentType] of active) {
        if (subagentType !== "worker" && subagentType !== "runner") continue;
        if (agentId.startsWith("pending:")) continue;
        if (sessionName === `${subagentType}#${agentId.slice(0, 8)}`) {
          return { agentId, subagentType };
        }
      }
      return undefined;
    };
    const contactBridge: ContactBridge = {
      contact(sessionName, question, context, signal) {
        const target = resolveContactTarget(sessionName);
        if (!target) {
          return Promise.resolve({ status: "error", message: CONTACT_FOREGROUND_GUIDANCE });
        }
        if (pendingContacts.has(target.agentId)) {
          return Promise.resolve({
            status: "error",
            message: `agent ${target.agentId} already has a pending question.`,
          });
        }
        if (signal?.aborted) {
          active.delete(target.agentId);
          return Promise.resolve({ status: "blocked", reason: "aborted" });
        }
        return new Promise<ContactOutcome>((resolve) => {
          const agentId = target.agentId;
          const timer = setTimeout(() => settleBlocked(agentId, "timeout"), contactTimeoutMs);
          const pending = {
            agentId,
            subagentType: target.subagentType,
            resolve,
            timer,
            abortCleanup: undefined as (() => void) | undefined,
          };
          pendingContacts.set(agentId, pending);
          if (signal) {
            const onAbort = () => settleBlocked(agentId, "aborted");
            signal.addEventListener("abort", onAbort, { once: true });
            pending.abortCleanup = () => signal.removeEventListener("abort", onAbort);
          }
          const failWake = (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[pi-subagents-lean] failed to wake supervisor for ${agentId}: ${message}`);
            settleBlocked(agentId, "wake-failed");
          };
          try {
            const lines = [
              `子代理 ${agentId}（${target.subagentType}）正在等待父代理回复。`,
              `问题：${question}`,
              ...(context ? [`上下文：${context}`] : []),
              `请调用 subagent({ op: "reply", agent_id: "${agentId}", message: "..." }) 回复。`,
            ];
            const wake = pi.sendMessage({
              customType: "subagent-contact",
              content: markGeneratedText(lines.join("\n")),
              display: true,
              details: {
                agentId,
                subagentType: target.subagentType,
                question,
                ...(context ? { context } : {}),
              },
            }, { deliverAs: "followUp", triggerTurn: true }) as unknown;
            if (wake && typeof (wake as Promise<unknown>).catch === "function") {
              (wake as Promise<unknown>).catch(failWake);
            }
          } catch (error) {
            failWake(error);
          }
        });
      },
    };
    (globalThis as Record<PropertyKey, unknown>)[CONTACT_BRIDGE_KEY] = contactBridge;
    const activeCount = (type: string) => {
      const reviewer = type === "reviewer";
      return [...active.values()].filter((t) => (t === "reviewer") === reviewer).length;
    };
    const concurrencyLimitError = (type: string, cap: number) => new Error(
      type === "reviewer"
        ? "reviewer runs are serial: one reviewer is already active. " +
          "Wait for its result before dispatching the next review."
        : `subagent concurrency limit: ${cap} workers already active. ` +
          "Wait for one to finish before dispatching more.",
    );
    const releaseNotified = (text: unknown) => {
      if (typeof text !== "string" || !text.includes("<task-id>")) return;
      for (const m of text.matchAll(/<task-id>([^<]+)<\/task-id>/g)) {
        active.delete(m[1]);
        const state = runnerRuns.get(m[1]);
        if (!state || state.final) releaseRunnerLease(m[1]);
      }
    };
    // Notifications are pi.sendMessage custom messages (steer while busy,
    // triggerTurn while idle), never a user prompt: read both shapes.
    pi.on("message_start", (e) => { if (e.message.role === "custom") releaseNotified(e.message.content); });
    pi.on("before_agent_start", (e) => {
      if (e.messageType === "user") spawnCount = 0;
      releaseNotified("prompt" in e ? e.prompt : e.message.content);
    });
    pi.on("session_shutdown", () => {
      sessionAbort.abort();
      sessionAbort = new AbortController();
      for (const agentId of [...pendingContacts.keys()]) settleBlocked(agentId, "shutdown");
      for (const state of runnerRuns.values()) {
        if (!state.final && !state.gateStarted) {
          const now = Date.now();
          const outcome: GateOutcome = {
            evidence: {
              verdict: "failed",
              checks: state.selected.map((entry) => entry.name),
              worktreeRoot: state.worktreeRoot,
              startedAt: state.startedAt,
              completedAt: now,
              durationMs: now - state.startedAt,
              index: { baseline: state.baseline, final: null, unchanged: false, conclusion: "unavailable" },
              results: state.selected.map((entry) => ({
                name: entry.name,
                verdict: "aborted",
                exitCode: null,
                signal: null,
                killed: false,
                timedOut: false,
                interrupted: true,
                durationMs: 0,
              })),
            },
            diagnostic: "session shutdown",
          };
          state.final = outcome;
          state.lease.release();
          if (state.agentId) persistRunnerGate(state.agentId, state.callId, outcome);
          state.resolveDone(outcome);
        }
      }
      heldNotifications.length = 0;
      consumedNotificationIds.clear();
      runnerRuns.clear();
      terminalEvents.clear();
      worktreeReservations.releaseAll();
      runnerLeases.clear();
      active.clear();
      resumed.clear();
      knownAgents.clear();
      settledContacts.clear();
      spawnCount = 0;
      for (const remove of removeAgentListeners.splice(0)) remove();
    });
    const onAgentTerminal = (info: unknown) => {
      const id = (info as { id?: unknown })?.id;
      if (typeof id !== "string") return;
      const status = (info as { status?: unknown })?.status;
      if (pendingContacts.has(id)) settleBlocked(id, typeof status === "string" ? status : "stopped");
      active.delete(id);
      const state = runnerRuns.get(id);
      if (state) {
        if (!state.final) void ensureRunnerGate(state);
      } else {
        terminalEvents.set(id, info);
        if (terminalEvents.size > 64) {
          const oldest = terminalEvents.keys().next().value;
          if (oldest) terminalEvents.delete(oldest);
        }
        releaseRunnerLease(id);
      }
    };
    const events = (pi as any).events;
    if (events && typeof events.on === "function") {
      const off = typeof events.off === "function"
        ? (channel: string, handler: (info: unknown) => void) => events.off(channel, handler)
        : typeof events.removeListener === "function"
          ? (channel: string, handler: (info: unknown) => void) => events.removeListener(channel, handler)
          : undefined;
      for (const channel of ["subagents:completed", "subagents:failed"]) {
        events.on(channel, onAgentTerminal);
        if (off) removeAgentListeners.push(() => off(channel, onAgentTerminal));
      }
    }

    const facadeParameters = createFacadeParameters(tools.get("Agent")?.parameters);
    const facadeTool: ToolDefinition<typeof facadeParameters, any, any> = {
      name: "subagent",
      label: "Subagent",
      description: "Subagents; help has full parameters.",
      parameters: facadeParameters,
      promptGuidelines: [
        "subagent: op=run requires prompt (<=280 chars), description, and subagent_type (worker/reviewer/researcher/runner).",
        "subagent: reply needs agent_id and message; result/steer need agent_id; steer needs message. Direct fields override input.",
        `subagent: foreground default; parallel workers up to ${maxActiveWorkers} via run_in_background:true, await notifications. Reviewer serial (one active). If blocked, use op=result with input '{"wait":true}'. Summarize; verify.`,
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
            const parsed = parseFacadeInput(requested);
            requested = parsed.ok
              ? typeof parsed.value === "string"
                ? parsed.value
                : parsed.value && typeof parsed.value === "object"
                  ? String((parsed.value as Record<string, unknown>).operation
                      ?? (parsed.value as Record<string, unknown>).op ?? "")
                  : ""
              : "";
          }
          const helpToolName = requested === "run"
            ? "Agent"
            : requested === "result"
              ? "get_subagent_result"
              : requested === "steer"
              ? "steer_subagent"
              : undefined;
          const helpTool = helpToolName ? tools.get(helpToolName) : undefined;
          const replyHelp = `reply -> subagent\n\nReply to a background worker/runner waiting in contact_supervisor.\n\nParameters:\n${JSON.stringify({
            type: "object",
            required: ["op", "agent_id", "message"],
            properties: {
              op: { const: "reply" },
              agent_id: { type: "string" },
              message: { type: "string" },
            },
          }, null, 2)}`;
          const contactHelp = `contact_supervisor -> child tool\n\n${CONTACT_SUPERVISOR_DESCRIPTION}\n\nParameters:\n${JSON.stringify(CONTACT_SUPERVISOR_PARAMETERS, null, 2)}`;
          const runGateHelp = requested === "run"
            ? "\n\nRunner advanced input (names only): {\"checks\":[\"name\"]} adds distinct named checks after the mandatory defaults from runnerGates in pi-subagents-lean.json in the Pi agent directory. Raw commands, legacy gate, unknown names, invalid policy, and non-runner checks are rejected before dispatch; no policy or no selected checks means unverified. Each check runs once in the linked worktree through the platform shell, the staged index is compared before and after the child and each check, and failures set isError with details.gate; background notices and result lookups wait for that one verdict and never rerun checks."
            : "";
          const text = helpTool
            ? `${requested} -> ${helpToolName}\n\n${helpTool.description ?? ""}\n\nParameters:\n${JSON.stringify(helpTool.parameters, null, 2)}${runGateHelp}`
            : requested === "reply"
              ? replyHelp
              : requested === "contact_supervisor"
                ? contactHelp
                : params.input
                  ? `Unrecognized help input ${JSON.stringify(params.input)}. Use op=help with input "run", "result", "steer", "reply", or "contact_supervisor" (JSON {"operation":"run"} also works).`
                  : "Subagent operations: run, result, steer, reply. Background worker/runner can call contact_supervisor to ask you a question; answer with op=reply, agent_id, message. Use op=help with input set to one operation for its complete parameters.";
          return { content: [{ type: "text", text }], details: {} };
        }
        const { op: _op, input, ...common } = params;
        let advanced: Record<string, unknown> = {};
        if (input) {
          const parsed = parseFacadeInput(input);
          if (!parsed.ok) {
            throw new Error(`subagent input is invalid JSON: ${parsed.error}`);
          }
          if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
            throw new Error("subagent input is invalid JSON: expected a JSON object");
          }
          advanced = parsed.value as Record<string, unknown>;
        }
        const routedParams: Record<string, any> = { ...advanced, ...common };
        if (params.op === "reply") {
          if (typeof routedParams.agent_id !== "string" || !routedParams.agent_id.trim()) {
            throw new Error("subagent reply requires agent_id.");
          }
          if (typeof routedParams.message !== "string" || !routedParams.message.trim()) {
            throw new Error("subagent reply requires message.");
          }
          return replyToPending(routedParams.agent_id.trim(), routedParams.message);
        }
        const toolName = getToolName(params.op);
        const target = tools.get(toolName);
        if (!target) {
          return {
            content: [{ type: "text", text: `subagent operation is unavailable: ${params.op}` }],
            details: {},
          };
        }
        let resumeId: string | undefined;
        let requestedChecks: unknown;
        if (params.op === "run") {
          if (Object.prototype.hasOwnProperty.call(advanced, "gate") ||
              Object.prototype.hasOwnProperty.call(routedParams, "gate")) {
            throw new Error("subagent legacy gate input is rejected; configure named checks in runnerGates and use input {\"checks\":[\"name\"]}.");
          }
          routedParams.subagent_type = validateRunType(routedParams.subagent_type);
          validateRunPrompt(routedParams.prompt);
          if (routedParams.subagent_type === "runner") {
            validateRunnerInvocationOptions(routedParams);
            validateRunnerWorkspace(ctx?.cwd);
          }
          if (Object.prototype.hasOwnProperty.call(routedParams, "checks")) {
            if (routedParams.subagent_type !== "runner") {
              throw new Error("subagent checks are runner-only; remove checks from non-runner runs.");
            }
            requestedChecks = routedParams.checks;
            delete routedParams.checks;
          }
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
            throw concurrencyLimitError(routedParams.subagent_type, cap);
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
          let result = await target.execute(callId, routedParams, signal, onUpdate, ctx);
          if (params.op === "result" && routedParams.agent_id) {
            const requested = String(routedParams.agent_id);
            const status = result?.details?.status;
            const terminal = status !== "running" && status !== "background" && status !== "queued";
            const resolvedId = typeof result?.details?.agentId === "string" ? result.details.agentId : undefined;
            const branchId = resolveBranchAgentId(requested, ctx);
            if (terminal) {
              suppressNotification(requested);
              suppressNotification(resolvedId);
              suppressNotification(branchId);
            }
            let state = findRunnerStateByRef(requested, ctx);
            if (!state && resolvedId) state = runnerRuns.get(resolvedId) ?? findRunnerStateByRef(resolvedId, ctx);
            if (state) {
              const key = state.agentId ?? resolvedId ?? requested;
              if (terminal) {
                suppressNotification(key);
                if (!state.final && !state.gateStarted) void ensureRunnerGate(state);
                const outcome = state.final ?? await state.donePromise;
                result = applyGateOutcome(result, outcome);
                active.delete(key);
              } else {
                const pending = pendingGateEvidence(state.selected, state.worktreeRoot, state.baseline, state.startedAt);
                result = result && typeof result === "object"
                  ? { ...result, details: { ...(result.details ?? {}), gate: pending } }
                  : result;
              }
            } else if (terminal) {
              for (const key of [requested, resolvedId, branchId]) {
                if (!key) continue;
                active.delete(key);
                releaseRunnerLease(key);
              }
              const recovered = recoverRunnerGate(requested, resolvedId, ctx);
              if (recovered) result = applyGateOutcome(result, recovered);
            }
          }
          return result;
        }
        const runnerAdmission = params.op === "run" && routedParams.subagent_type === "runner"
          ? await resolveRunnerGate(ctx?.cwd, {
              config: resolvedConfig,
              configPath,
              configError,
              requestedChecks,
              signal,
            })
          : undefined;
        const runnerLease = runnerAdmission
          ? worktreeReservations.reserve(runnerAdmission.worktreeRoot)
          : undefined;
        if (runnerAdmission && !runnerLease) {
          throw new Error(
            `runner worktree ${runnerAdmission.worktreeRoot} is busy; wait for the active runner to reach a terminal state.`,
          );
        }
        let baselineIndex: string | undefined;
        try {
          baselineIndex = runnerAdmission
            ? await readGitTreeHash(runnerAdmission.worktreeRoot, signal, "runner gate baseline unavailable")
            : undefined;
          const finalCap = routedParams.subagent_type === "reviewer"
            ? maxActiveReviewers
            : maxActiveWorkers;
          if (activeCount(routedParams.subagent_type) >= finalCap) {
            throw concurrencyLimitError(routedParams.subagent_type, finalCap);
          }
          if (spawnCount >= maxSubagentSpawnsPerRun) {
            throw new Error(
              `subagent spawn budget exhausted: ${spawnCount}/${maxSubagentSpawnsPerRun} spawns used in this user run; ` +
              `raise maxSubagentSpawnsPerRun in ${configPath}.`,
            );
          }
        } catch (error) {
          runnerLease?.release();
          throw error;
        }
        const dispatchStartedAt = Date.now();
        spawnCount += 1;
        // Reserve the slot before dispatch so parallel calls in one message
        // cannot race past the cap; swap the placeholder for the real agent
        // id once a background run reports it.
        const placeholder = `pending:${callId}`;
        active.set(placeholder, routedParams.subagent_type);
        if (runnerLease) runnerLeases.set(placeholder, runnerLease);
        if (resumeId !== undefined) resumed.add(resumeId);
        try {
          const rawResult = await target.execute(callId, routedParams, signal, onUpdate, ctx);
          active.delete(placeholder);
          const agentId = typeof rawResult?.details?.agentId === "string" ? rawResult.details.agentId : undefined;
          if (agentId) {
            knownAgents.add(agentId);
            consumedNotificationIds.delete(agentId);
          }
          if (resumeId !== undefined) consumedNotificationIds.delete(resumeId);
          if (!runnerAdmission || !runnerLease || !baselineIndex) {
            if (routedParams.run_in_background && agentId) {
              active.set(agentId, routedParams.subagent_type);
              const lease = runnerLeases.get(placeholder);
              if (lease) {
                runnerLeases.delete(placeholder);
                runnerLeases.set(agentId, lease);
              }
            } else {
              releaseRunnerLease(placeholder);
            }
            return rawResult;
          }
          const deferred = createDeferredGateOutcome();
          const state: UpstreamGateState = {
            agentId,
            placeholder,
            callId,
            selected: runnerAdmission.selected,
            worktreeRoot: runnerAdmission.worktreeRoot,
            baseline: baselineIndex,
            timeoutMs: gateTimeoutMinutes * 60_000,
            signal,
            sessionSignal: ctx?.signal,
            lease: runnerLease,
            startedAt: dispatchStartedAt,
            requestedName: typeof routedParams.name === "string" ? routedParams.name : undefined,
            gateStarted: false,
            ...deferred,
          };
          const rawStatus = rawResult?.details?.status;
          const heldBackground = rawStatus === "background" || rawStatus === "running" || rawStatus === "queued"
            || (routedParams.run_in_background === true &&
              rawStatus !== "completed" && rawStatus !== "error" &&
              rawStatus !== "aborted" && rawStatus !== "stopped" && rawStatus !== "steered");
          if (heldBackground && agentId) {
            active.set(agentId, routedParams.subagent_type);
            runnerLeases.delete(placeholder);
            runnerLeases.set(agentId, runnerLease);
            runnerRuns.set(agentId, state);
            if (terminalEvents.has(agentId)) {
              terminalEvents.delete(agentId);
              void ensureRunnerGate(state);
            }
            const pending = pendingGateEvidence(runnerAdmission.selected, runnerAdmission.worktreeRoot, baselineIndex, dispatchStartedAt);
            return rawResult && typeof rawResult === "object"
              ? { ...rawResult, details: { ...(rawResult.details ?? {}), gate: pending } }
              : rawResult;
          }
          runnerLeases.delete(placeholder);
          if (agentId) {
            runnerLeases.set(agentId, runnerLease);
            runnerRuns.set(agentId, state);
          }
          void ensureRunnerGate(state);
          const outcome = await state.donePromise;
          return applyGateOutcome(rawResult, outcome);
        } catch (error) {
          active.delete(placeholder);
          releaseRunnerLease(placeholder);
          if (resumeId !== undefined) resumed.delete(resumeId);
          throw error;
        }
      },
    };
    pi.registerTool(decorateWithCollapsedDisplay(facadeTool));
  };
}

export default createSubagentsFacade();
