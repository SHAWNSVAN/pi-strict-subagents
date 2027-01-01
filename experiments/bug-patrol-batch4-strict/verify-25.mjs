// Bug Patrol #25 validation: gate subprocess with delayed stdout pipe closure.
// Runs against the pinned baseline in REPO (read-only). Writes one JSON report to stdout.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = process.env.REPO || "/Users/svan/orca/workspaces/pi-strict-subagents/bugpatrol-strict";
const deps = process.env.DEPS || "/Users/svan/orca/workspaces/pi-strict-subagents/bug-patrol-batch3-strict/node_modules";
const jitiPath = process.env.JITI_PATH || "/Users/svan/node_modules/jiti/lib/jiti.mjs";
const { Type } = createRequire(join(deps, "noop.js"))("typebox");

const tempRoots = [];
const isolatedHome = mkdtempSync(join(tmpdir(), "v25-home-"));
tempRoots.push(isolatedHome);
process.env.HOME = isolatedHome;
process.env.PI_CODING_AGENT_DIR = join(isolatedHome, "pi-agent");
process.on("exit", () => {
  for (const root of tempRoots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

const { createJiti } = await import(jitiPath);
const jiti = createJiti(import.meta.url, { moduleCache: false });
const mod = await jiti.import(join(repo, "index.ts"));
const { createSubagentsFacade, RUNNER_GATE_ENTRY_TYPE } = mod;
const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
const dirty = execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" }).trim();

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "v25-wt-"));
  tempRoots.push(root);
  const main = join(root, "main");
  const linked = join(root, "linked");
  mkdirSync(main);
  git(main, ["init", "-q"]);
  writeFileSync(join(main, "README.md"), "fixture\n");
  git(main, ["add", "."]);
  git(main, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"]);
  git(main, ["worktree", "add", "-q", "--detach", linked]);
  const commonDir = realpathSync(git(main, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  return { root, main, linked, commonDir };
}

function makePi(execState) {
  const tools = [];
  const handlers = new Map();
  const eventHandlers = new Map();
  const noOp = () => undefined;
  const pi = {
    registerTool(tool) { tools.push(tool); },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerCommand: noOp,
    registerShortcut: noOp,
    registerMessageRenderer: noOp,
    sendMessage(message, options) { execState.sent.push({ message, options }); },
    appendEntry(customType, data) { execState.appendEntries.push({ customType, data }); },
    events: {
      on(channel, handler) {
        const list = eventHandlers.get(channel) ?? [];
        list.push(handler);
        eventHandlers.set(channel, list);
        return () => {};
      },
      off: noOp,
      removeListener: noOp,
      emit(channel, data) {
        for (const handler of [...(eventHandlers.get(channel) ?? [])]) handler(data);
      },
    },
  };
  return { pi, tools, handlers, eventHandlers };
}

function makeParent(gateConfig, execState = {}) {
  execState.sent ??= [];
  execState.appendEntries ??= [];
  const env = makePi(execState);
  let agentCalls = 0;
  let lastAgentId;
  const captured = { lastAgentId, agentCalls: () => agentCalls };
  const hooks = { captured };
  const upstream = (pi) => {
    pi.on("agent_before_settle", () => undefined);
    for (const name of ["Agent", "get_subagent_result", "steer_subagent"]) {
      const parameters = name === "Agent"
        ? Type.Object({
            prompt: Type.String(),
            description: Type.String(),
            subagent_type: Type.String(),
            run_in_background: Type.Optional(Type.Boolean()),
            inherit_context: Type.Optional(Type.Boolean()),
            resume: Type.Optional(Type.String()),
            name: Type.Optional(Type.String()),
          })
        : name === "get_subagent_result"
          ? Type.Object({
              agent_id: Type.String(),
              wait: Type.Optional(Type.Boolean()),
              verbose: Type.Optional(Type.Boolean()),
            })
          : Type.Object({ agent_id: Type.String(), message: Type.String() });
      pi.registerTool({
        name,
        description: name,
        parameters,
        async execute(callId, params) {
          if (name === "Agent") {
            agentCalls += 1;
            if (agentCalls > 1) throw new Error("probe-reached-upstream");
            const id = "agent-1";
            captured.lastAgentId = id;
            return {
              content: [{ type: "text", text: `child ok ${id}` }],
              details: { status: "completed", agentId: id },
            };
          }
          if (name === "get_subagent_result") {
            return {
              content: [{ type: "text", text: "result child ok" }],
              details: { status: "completed", agentId: params.agent_id },
            };
          }
          return { content: [{ type: "text", text: "ok" }], details: { status: "completed" } };
        },
      });
    }
  };
  createSubagentsFacade(upstream, {
    ...gateConfig,
    maxActiveWorkers: 1,
    maxActiveReviewers: 1,
    maxSubagentSpawnsPerRun: 64,
  })(env.pi);
  return { ...env, execState, facade: env.tools.find((tool) => tool.name === "subagent"), captured, hooks };
}

let callSeq = 0;
function dispatchRunner(parent, cwd) {
  return parent.facade.execute(`v25-run-${++callSeq}`, {
    op: "run",
    prompt: "Run bounded gate validation",
    description: "bounded gate validation",
    subagent_type: "runner",
  }, undefined, undefined, { cwd });
}

function resultCall(parent, agentId, cwd) {
  return parent.facade.execute(`v25-result-${++callSeq}`, {
    op: "result",
    agent_id: agentId,
  }, undefined, undefined, { cwd });
}

function settleWithin(promise, ms) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timeout" }), ms);
  });
  return Promise.race([
    promise.then(
      (value) => ({ kind: "fulfilled", value }),
      (error) => ({ kind: "rejected", error: error instanceof Error ? error.message : String(error) }),
    ),
    deadline,
  ]).finally(() => clearTimeout(timer));
}

function summarizeGateResult(result) {
  const gate = result?.details?.gate;
  return {
    isError: result?.isError,
    status: result?.details?.status,
    error: result?.details?.error,
    gate: gate ? {
      verdict: gate.verdict,
      checks: gate.checks,
      startedAt: gate.startedAt,
      completedAt: gate.completedAt,
      durationMs: gate.durationMs,
      indexConclusion: gate.index?.conclusion,
      results: (gate.results ?? []).map((entry) => ({
        name: entry.name,
        verdict: entry.verdict,
        exitCode: entry.exitCode,
        signal: entry.signal,
        killed: entry.killed,
        timedOut: entry.timedOut,
        interrupted: entry.interrupted,
        durationMs: entry.durationMs,
      })),
    } : undefined,
    text: (result?.content ?? []).map((entry) => entry.text ?? "").join("\n").slice(0, 600),
  };
}

function persistedGate(execState) {
  const entries = execState.appendEntries.filter((entry) => entry.customType === RUNNER_GATE_ENTRY_TYPE);
  const last = entries.at(-1);
  return last ? { count: entries.length, verdict: last.data?.verdict, agentId: last.data?.agentId, durationMs: last.data?.durationMs } : { count: 0 };
}

async function probeLease(parent, cwd) {
  const before = parent.captured.agentCalls();
  const outcome = await settleWithin(dispatchRunner(parent, cwd), 500);
  const after = parent.captured.agentCalls();
  if (outcome.kind === "rejected" && /busy/i.test(outcome.error)) {
    return { state: "held", error: outcome.error, reachedUpstream: false, agentCalls: after - before };
  }
  if (outcome.kind === "rejected" && /probe-reached-upstream/.test(outcome.error)) {
    return { state: "free", error: outcome.error, reachedUpstream: true, agentCalls: after - before };
  }
  if (outcome.kind === "fulfilled") {
    return { state: "free", reachedUpstream: true, agentCalls: after - before };
  }
  return { state: "indeterminate-within-window", outcome, reachedUpstream: after > before, agentCalls: after - before };
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid) {
  if (!pid) return { pid, attempted: false, aliveAfter: false };
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  return { pid, attempted: true, aliveAfter: pidAlive(pid) };
}

function gateConfig(fixture, command, extra = {}) {
  return {
    runnerGates: {
      [fixture.commonDir]: {
        defaults: ["test"],
        checks: { test: command },
      },
    },
    ...extra,
  };
}

function writeDelayScript(fixture, name) {
  const scriptPath = join(fixture.root, `${name}.cjs`);
  writeFileSync(scriptPath, `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const quickFile = process.argv[2];
const pidFile = process.argv[3];
const holdMs = Number(process.argv[4]);
const detached = process.argv[5] === "detached";
if (quickFile && fs.existsSync(quickFile)) {
  process.stdout.write("quick");
  process.exit(0);
}
const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, " + holdMs + ")"], {
  stdio: ["ignore", "inherit", "inherit"],
  detached,
});
if (pidFile) fs.writeFileSync(pidFile, String(child.pid));
child.unref();
process.stdout.write("parent-exit");
process.exit(0);
`);
  return scriptPath;
}

async function scenarioNormalExit() {
  const fixture = createFixture();
  const command = `node -e "process.stdout.write('normal-ok'); process.exit(0)"`;
  const execState = {};
  const parent = makeParent(gateConfig(fixture, command, { gateTimeoutMinutes: 1 }), execState);
  const start = Date.now();
  const outcome = await settleWithin(dispatchRunner(parent, fixture.linked), 3000);
  const elapsedMs = Date.now() - start;
  const lease = await probeLease(parent, fixture.linked);
  return {
    observationWindowMs: 3000,
    settled: outcome.kind === "fulfilled",
    outcomeKind: outcome.kind,
    error: outcome.kind === "rejected" ? outcome.error : undefined,
    elapsedMs,
    result: outcome.kind === "fulfilled" ? summarizeGateResult(outcome.value) : undefined,
    persistedGate: persistedGate(execState),
    leaseProbeAfterSettle: lease,
  };
}

async function scenarioTimeout() {
  const fixture = createFixture();
  const command = `node -e "setTimeout(()=>{}, 10000)"`;
  const execState = {};
  const parent = makeParent(gateConfig(fixture, command, { gateTimeoutMinutes: 0.002 }), execState);
  const start = Date.now();
  const outcome = await settleWithin(dispatchRunner(parent, fixture.linked), 3000);
  const elapsedMs = Date.now() - start;
  const lease = await probeLease(parent, fixture.linked);
  return {
    observationWindowMs: 3000,
    configuredTimeoutMs: 0.002 * 60_000,
    settled: outcome.kind === "fulfilled",
    outcomeKind: outcome.kind,
    error: outcome.kind === "rejected" ? outcome.error : undefined,
    elapsedMs,
    result: outcome.kind === "fulfilled" ? summarizeGateResult(outcome.value) : undefined,
    persistedGate: persistedGate(execState),
    leaseProbeAfterSettle: lease,
  };
}

async function scenarioStdoutDelayedSameGroup() {
  const fixture = createFixture();
  const holdMs = 800;
  const scriptPath = writeDelayScript(fixture, "delay-same-group");
  const pidFile = join(fixture.root, "grandchild.pid");
  const command = `node ${JSON.stringify(scriptPath)} ${JSON.stringify("")} ${JSON.stringify(pidFile)} ${holdMs} same-group`;
  const execState = {};
  const parent = makeParent(gateConfig(fixture, command, { gateTimeoutMinutes: 0.1 }), execState);
  const start = Date.now();
  const outcome = await settleWithin(dispatchRunner(parent, fixture.linked), 3000);
  const elapsedMs = Date.now() - start;
  const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : undefined;
  const pidAliveAfterSettle = pidAlive(pid);
  const lease = await probeLease(parent, fixture.linked);
  return {
    observationWindowMs: 3000,
    holdMs,
    sameProcessGroup: true,
    settled: outcome.kind === "fulfilled",
    outcomeKind: outcome.kind,
    error: outcome.kind === "rejected" ? outcome.error : undefined,
    elapsedMs,
    delayedUntilPipeClose: elapsedMs >= holdMs - 100,
    grandchildPid: pid,
    grandchildAliveAfterSettle: pidAliveAfterSettle,
    result: outcome.kind === "fulfilled" ? summarizeGateResult(outcome.value) : undefined,
    persistedGate: persistedGate(execState),
    leaseProbeAfterSettle: lease,
  };
}

async function scenarioStdoutDelayedEscapedGroup() {
  const fixture = createFixture();
  const holdMs = 2500;
  const observationMs = 1200;
  const configuredTimeoutMs = 0.005 * 60_000; // 300 ms
  const scriptPath = writeDelayScript(fixture, "delay-escaped");
  const pidFile = join(fixture.root, "grandchild.pid");
  const quickFile = join(fixture.root, "quick.flag");
  const command = `node ${JSON.stringify(scriptPath)} ${JSON.stringify(quickFile)} ${JSON.stringify(pidFile)} ${holdMs} detached`;
  const execState = {};
  const parent = makeParent(gateConfig(fixture, command, { gateTimeoutMinutes: 0.005 }), execState);
  let cleanup = { attempted: false };
  const start = Date.now();
  const dispatchPromise = dispatchRunner(parent, fixture.linked);
  const observed = await settleWithin(dispatchPromise, observationMs);
  const elapsedAtObservationMs = Date.now() - start;

  while (!existsSync(pidFile) && Date.now() - start < 500) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : undefined;
  const grandchildAliveAtObservation = pidAlive(pid);

  const leaseProbeAtObservation = await probeLease(parent, fixture.linked);
  const resultPromise = resultCall(parent, "agent-1", fixture.linked);
  const resultProbeAtObservation = await settleWithin(resultPromise, 400);

  // Cleanup the escaped grandchild so this validation never leaves a live process.
  cleanup = { ...killPid(pid), holdMs, note: "SIGKILL escaped grandchild after observation window" };
  for (let attempt = 0; attempt < 100 && pidAlive(pid); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  cleanup.aliveAfter = pidAlive(pid);
  writeFileSync(quickFile, "quick");

  const afterCleanup = await settleWithin(dispatchPromise, 2000);
  const elapsedAfterCleanupMs = Date.now() - start;
  const resultAfterCleanup = await settleWithin(resultPromise, 2000);
  const leaseAfterCleanup = await probeLease(parent, fixture.linked);
  cleanup.aliveAtScenarioEnd = pidAlive(pid);

  return {
    observationWindowMs: observationMs,
    configuredTimeoutMs,
    holdMs,
    sameProcessGroup: false,
    grandchildPid: pid,
    grandchildAliveAtObservation,
    atObservation: {
      elapsedMs: elapsedAtObservationMs,
      dispatchSettled: observed.kind !== "timeout",
      dispatchOutcomeKind: observed.kind,
      leaseProbe: leaseProbeAtObservation,
      resultProbeKind: resultProbeAtObservation.kind,
    },
    cleanup,
    afterCleanup: {
      elapsedMs: elapsedAfterCleanupMs,
      dispatchOutcomeKind: afterCleanup.kind,
      resultOutcomeKind: resultAfterCleanup.kind,
      result: afterCleanup.kind === "fulfilled" ? summarizeGateResult(afterCleanup.value) : undefined,
      resultReturned: resultAfterCleanup.kind === "fulfilled" ? summarizeGateResult(resultAfterCleanup.value) : undefined,
      persistedGate: persistedGate(execState),
      leaseProbe: leaseAfterCleanup,
    },
  };
}

const results = {
  metadata: {
    baselineHead: head,
    worktreeStatusShort: dirty,
    node: process.version,
    platform: process.platform,
  },
  scenarios: {
    normalExit: await scenarioNormalExit(),
    timeout: await scenarioTimeout(),
    stdoutDelayedSameGroup: await scenarioStdoutDelayedSameGroup(),
    stdoutDelayedEscapedGroup: await scenarioStdoutDelayedEscapedGroup(),
  },
};
console.log(JSON.stringify(results, null, 2));
