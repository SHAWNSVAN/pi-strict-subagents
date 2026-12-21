// pi-subagents-lean: one provider-facing facade over the full subagents runtime.
// Complete operation schemas stay local and are disclosed through help on demand.
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import subagents from "@tintinweb/pi-subagents/src/index.ts";
import { Text } from "@earendil-works/pi-tui";
import { mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
type FacadeOperation = "run" | "result" | "steer" | "reply" | "help";

export const DEFAULT_CONTACT_TIMEOUT_MINUTES = 20;
export const DEFAULT_MAX_SUBAGENT_SPAWNS_PER_RUN = 64;
export const DEFAULT_GATE_TIMEOUT_MINUTES = 10;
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
      const sessionName = manager?.getSessionName?.() ?? (ctx as any)?.sessionName;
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
const FACADE_PARAMETERS = Type.Object({
  op: Type.Unsafe<FacadeOperation>({
    type: "string",
    enum: ["run", "result", "steer", "reply", "help"],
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

type ParsedFacadeInput = { ok: true; value: unknown } | { ok: false; error: string };
const MAX_PARSED_INPUT_CACHE = 32;

function parseFacadeInput(
  input: string,
  cache: Map<string, ParsedFacadeInput>,
): ParsedFacadeInput {
  const cached = cache.get(input);
  if (cached) {
    cache.delete(input);
    cache.set(input, cached);
    return cached;
  }
  let parsed: ParsedFacadeInput;
  try {
    parsed = { ok: true, value: JSON.parse(input) as unknown };
  } catch (error) {
    parsed = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  cache.set(input, parsed);
  if (cache.size > MAX_PARSED_INPUT_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return parsed;
}

function renderParams(
  params: Record<string, unknown>,
  parseCache: Map<string, ParsedFacadeInput>,
): Record<string, unknown> {
  const { op: _op, input, ...common } = params;
  if (typeof input !== "string" || !input) return common;
  const parsed = parseFacadeInput(input, parseCache);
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

export async function resolveGitWorkspace(
  pi: ExtensionAPI,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ worktreeRoot: string; commonDir: string }> {
  const exec = (pi as unknown as { exec?: unknown }).exec;
  if (typeof exec !== "function") return resolveRunnerWorkspacePath(cwd);
  const run = async (args: string[]): Promise<string | undefined> => {
    const result = await (exec as (command: string, args: string[], options: Record<string, unknown>) => Promise<unknown>)
      .call(pi, "git", args, { cwd, signal });
    if (result === undefined) return undefined;
    const value = result as { stdout?: unknown; stderr?: unknown; code?: unknown; killed?: unknown };
    if (typeof value.code !== "number") {
      throw new Error(`git ${args.join(" ")} failed in ${cwd}: invalid exec result`);
    }
    if (value.killed || value.code !== 0) {
      const detail = String(value.stderr ?? "").trim() || `exit ${value.code}`;
      throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${detail}`);
    }
    return String(value.stdout ?? "").trim();
  };
  const common = await run(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const root = await run(["rev-parse", "--show-toplevel"]);
  if (!common || !root) return resolveRunnerWorkspacePath(cwd);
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
// (always foreground). Override in ~/.pi/agent/pi-subagents-lean.json:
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
  isReserved(root: string): boolean;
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
    isReserved(root: string) {
      return busy.has(realpathSync(root));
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
  pi: ExtensionAPI,
  cwd: string,
  options: {
    config: SubagentsLeanConfig;
    configPath: string;
    configError?: string;
    requestedChecks?: unknown;
    signal?: AbortSignal;
  },
): Promise<{ worktreeRoot: string; commonDir: string; selected: SelectedRunnerCheck[] }> {
  const workspace = await resolveGitWorkspace(pi, cwd, options.signal);
  const policy = resolveRunnerGatePolicy(options.config, options.configPath, workspace.commonDir, options.configError);
  const selected = selectRunnerGateChecks(policy, options.requestedChecks, options.configPath, workspace.commonDir);
  return { ...workspace, selected };
}

function configFilePath(): string {
  return join(homedir(), ".pi", "agent", "pi-subagents-lean.json");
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
  resolveGateTimeoutMinutes(resolvedConfig);
  const researcherTools = resolvedConfig.researcherTools === undefined
    ? undefined
    : validateResearcherTools(resolvedConfig.researcherTools);
  if (researcherTools && JSON.stringify(researcherTools) !== JSON.stringify(DEFAULT_RESEARCHER_TOOLS)) {
    materializeResearcherAgent(researcherTools);
  } else {
    removeGeneratedResearcherAgent();
  }
  return (pi: ExtensionAPI): void => {
    const tools = new Map<string, CapturedTool>();
    upstream(capturePi(pi, tools));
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
    const parsedInputCache = new Map<string, ParsedFacadeInput>();
    const worktreeReservations = createRunnerWorktreeReservations();
    const runnerLeases = new Map<string, RunnerWorktreeLease>();
    const releaseRunnerLease = (key: string) => {
      const lease = runnerLeases.get(key);
      if (!lease) return;
      runnerLeases.delete(key);
      lease.release();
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
        if (sessionName === `${subagentType}#${agentId.slice(0, 8)}` || sessionName === agentId) {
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
              content: lines.join("\n"),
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
    const releaseNotified = (text: unknown) => {
      if (typeof text !== "string" || !text.includes("<task-id>")) return;
      for (const m of text.matchAll(/<task-id>([^<]+)<\/task-id>/g)) {
        active.delete(m[1]);
        releaseRunnerLease(m[1]);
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
      for (const agentId of [...pendingContacts.keys()]) settleBlocked(agentId, "shutdown");
      worktreeReservations.releaseAll();
      runnerLeases.clear();
      active.clear();
      resumed.clear();
      knownAgents.clear();
      settledContacts.clear();
      parsedInputCache.clear();
      spawnCount = 0;
      for (const remove of removeAgentListeners.splice(0)) remove();
    });
    const onAgentTerminal = (info: unknown) => {
      const id = (info as { id?: unknown })?.id;
      if (typeof id !== "string") return;
      const status = (info as { status?: unknown })?.status;
      if (pendingContacts.has(id)) settleBlocked(id, typeof status === "string" ? status : "stopped");
      active.delete(id);
      releaseRunnerLease(id);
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

    const facadeTool: ToolDefinition<typeof FACADE_PARAMETERS, any, any> = {
      name: "subagent",
      label: "Subagent",
      description: "Subagents; help has full parameters.",
      parameters: FACADE_PARAMETERS,
      promptGuidelines: [
        "subagent: op=run requires prompt (<=280 chars: goal, scope, acceptance criteria), description (3-5 words), and subagent_type (worker/reviewer/researcher/runner).",
        "subagent: reply needs agent_id and message to answer contact_supervisor; result/steer need agent_id; steer needs message. Direct fields override input.",
        `subagent: foreground default; parallel workers up to ${maxActiveWorkers} via run_in_background:true, await notifications. Reviewer serial (one active). If blocked, use op=result with input '{"wait":true}'. Summarize; verify.`,
      ],
      prepareArguments: prepareFacadeArguments,
      renderCall(args, theme, context) {
        const prepared = prepareFacadeArguments(args);
        const routed = renderParams(prepared, parsedInputCache);
        const op = prepared.op;
        const target = tools.get(getToolName(op));
        if (target?.renderCall) {
          return target.renderCall(routed, theme, { ...context, args: routed });
        }
        return new Text(theme.fg("toolTitle", `subagent ${op}`), 0, 0);
      },
      renderResult(result, options, theme, context) {
        const facadeArgs = prepareFacadeArguments(context.args);
        const routed = renderParams(facadeArgs, parsedInputCache);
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
            const parsed = parseFacadeInput(requested, parsedInputCache);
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
            ? "\n\nRunner advanced input (names only): {\"checks\":[\"name\"]} adds distinct named checks after the mandatory defaults from runnerGates in ~/.pi/agent/pi-subagents-lean.json. Raw commands, legacy gate, unknown names, invalid policy, and non-runner checks are rejected before dispatch; no policy or no selected checks means unverified."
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
          const parsed = parseFacadeInput(input, parsedInputCache);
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
          if (routedParams.subagent_type === "runner") validateRunnerWorkspace(ctx?.cwd);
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
            releaseRunnerLease(routedParams.agent_id);
          }
          return result;
        }
        const runnerAdmission = params.op === "run" && routedParams.subagent_type === "runner"
          ? await resolveRunnerGate(pi, ctx?.cwd, {
              config: resolvedConfig,
              configPath,
              configError,
              requestedChecks,
              signal,
            })
          : undefined;
        if (spawnCount >= maxSubagentSpawnsPerRun) {
          throw new Error(
            `subagent spawn budget exhausted: ${spawnCount}/${maxSubagentSpawnsPerRun} spawns used in this user run; ` +
            `raise maxSubagentSpawnsPerRun in ${configPath}.`,
          );
        }
        const runnerLease = runnerAdmission
          ? worktreeReservations.reserve(runnerAdmission.worktreeRoot)
          : undefined;
        if (runnerAdmission && !runnerLease) {
          throw new Error(
            `runner worktree ${runnerAdmission.worktreeRoot} is busy; wait for the active runner to reach a terminal state.`,
          );
        }
        const gateDetails = runnerAdmission
          ? {
              verdict: "unverified" as const,
              checks: runnerAdmission.selected.map((entry) => entry.name),
              worktreeRoot: runnerAdmission.worktreeRoot,
            }
          : undefined;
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
          const result = gateDetails && rawResult
            ? { ...rawResult, details: { ...(rawResult.details ?? {}), gate: gateDetails } }
            : rawResult;
          const agentId = rawResult?.details?.agentId;
          if (typeof agentId === "string" && agentId) knownAgents.add(agentId);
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
          return result;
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
