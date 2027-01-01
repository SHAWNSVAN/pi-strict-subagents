import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const extensionModule = await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)));
const { createSubagentsFacade, resolveGateTimeoutMinutes, DEFAULT_GATE_TIMEOUT_MINUTES } = extensionModule;

const tempRoots = [];
process.on("exit", () => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "gate-policy-wt-"));
  tempRoots.push(root);
  const main = join(root, "main");
  const linkedA = join(root, "linked-a");
  const linkedB = join(root, "linked-b");
  mkdirSync(main);
  git(main, ["init", "-q"]);
  writeFileSync(join(main, "README.md"), "fixture\n");
  git(main, ["add", "."]);
  git(main, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"]);
  git(main, ["worktree", "add", "-q", "--detach", linkedA]);
  git(main, ["worktree", "add", "-q", "--detach", linkedB]);
  const commonDir = realpathSync(git(main, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const subdir = join(linkedA, "nested", "dir");
  mkdirSync(subdir, { recursive: true });
  return { root, main, linkedA, linkedB, commonDir, subdir };
}

function isolateHome(config) {
  const root = mkdtempSync(join(tmpdir(), "gate-policy-home-"));
  tempRoots.push(root);
  const previousHome = process.env.HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = root;
  const agentDir = join(root, "pi-agent");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const configPath = join(agentDir, "pi-subagents-lean.json");
  if (config !== undefined) {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, typeof config === "string" ? config : JSON.stringify(config));
  }
  return {
    root,
    configPath,
    restore() {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function makeFakePi(execState = {}) {
  execState.appendEntries ??= [];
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
    sendMessage: noOp,
    appendEntry(customType, data) { execState.appendEntries.push({ customType, data }); },
    events: {
      on(channel, handler) {
        const list = eventHandlers.get(channel) ?? [];
        list.push(handler);
        eventHandlers.set(channel, list);
        return () => {
          const current = eventHandlers.get(channel);
          if (!current) return;
          const index = current.indexOf(handler);
          if (index >= 0) current.splice(index, 1);
        };
      },
      off(channel, handler) {
        const current = eventHandlers.get(channel);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      },
      removeListener(channel, handler) {
        this.off(channel, handler);
      },
      emit(channel, data) {
        for (const handler of [...(eventHandlers.get(channel) ?? [])]) handler(data);
      },
    },
  };
  return {
    pi,
    tools,
    emit(event, ...args) {
      for (const handler of handlers.get(event) ?? []) handler(...args);
    },
  };
}

function makeFakeUpstream(calls = [], hooks = {}) {
  let seq = 0;
  return (pi) => {
    for (const name of ["Agent", "get_subagent_result", "steer_subagent", "SubagentWorkflow"]) {
      const parameters = name === "Agent"
        ? Type.Object({
            prompt: Type.String(),
            description: Type.String(),
            subagent_type: Type.String(),
            run_in_background: Type.Optional(Type.Boolean()),
            inherit_context: Type.Optional(Type.Boolean()),
            resume: Type.Optional(Type.String()),
          })
        : Type.Object({
            agent_id: Type.String(),
            message: Type.Optional(Type.String()),
            wait: Type.Optional(Type.Boolean()),
          });
      pi.registerTool({
        name,
        description: name,
        parameters,
        async execute(callId, params, signal, onUpdate, ctx) {
          calls.push({ name, callId, params, ctx });
          if (name === "Agent" && hooks.onAgent) {
            return hooks.onAgent({ callId, params, nextId: () => `agent-${++seq}` });
          }
          if (name === "Agent") {
            const id = `agent-${++seq}`;
            if (params.run_in_background) {
              return { content: [{ type: "text", text: `background ${id}` }], details: { agentId: id, status: "background" } };
            }
            return { content: [{ type: "text", text: "ok" }], details: { status: "completed", agentId: id } };
          }
          if (name === "get_subagent_result") {
            return { content: [{ type: "text", text: "done" }], details: { status: "completed", agentId: params.agent_id } };
          }
          return { content: [{ type: "text", text: "ok" }], details: { status: "completed" } };
        },
      });
    }
  };
}

function makeParent(config, execState, hooks) {
  const env = makeFakePi(execState);
  const calls = [];
  createSubagentsFacade(makeFakeUpstream(calls, hooks), config)(env.pi);
  return { ...env, facade: env.tools[0], calls };
}

let callSeq = 0;
function dispatch(parent, overrides = {}, cwd) {
  const params = {
    op: "run",
    prompt: "Run the gate task",
    description: "run gate task",
    subagent_type: "runner",
    ...overrides,
  };
  return parent.facade.execute(`gate-call-${++callSeq}`, params, undefined, undefined, { cwd });
}

async function rejection(promise) {
  let caught;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, "expected rejection");
  return caught;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, message = "condition not met") {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(5);
  }
  assert.ok(check(), message);
}

test("runner resolves shared defaults from canonical common dir, dedupes additions, and keeps compact input clean", async () => {
  const fixture = createFixture();
  const home = isolateHome({
    runnerGates: {
      [fixture.commonDir]: {
        defaults: ["test", "test"],
        checks: { test: 'node -e "process.exit(0)"', lint: 'node -e "process.exit(0)"', format: 'node -e "process.exit(0)"' },
      },
    },
  });
  const execState = {};
  try {
    const parent = makeParent(undefined, execState);
    const first = await dispatch(parent, { input: JSON.stringify({ checks: ["lint", "lint", "test"] }) }, fixture.subdir);
    assert.equal(first.details.gate.verdict, "passed");
    assert.deepEqual(first.details.gate.checks, ["test", "lint"]);
    assert.equal(first.details.gate.worktreeRoot, realpathSync(fixture.linkedA));
    assert.equal(parent.calls.length, 1);
    assert.equal(parent.calls[0].params.subagent_type, "runner");
    assert.equal("checks" in parent.calls[0].params, false);
    assert.equal("gate" in parent.calls[0].params, false);

    const sibling = await dispatch(parent, { input: JSON.stringify({ checks: ["format"] }) }, fixture.linkedB);
    assert.deepEqual(sibling.details.gate.checks, ["test", "format"]);
    assert.equal(sibling.details.gate.verdict, "passed");
  } finally {
    home.restore();
  }
});

test("runner rejects unknown, raw-command, legacy gate, non-runner, and invalid policy without consuming budget", async () => {
  const fixture = createFixture();
  const home = isolateHome({
    maxSubagentSpawnsPerRun: 1,
    runnerGates: {
      [fixture.commonDir]: {
        defaults: ["test"],
        checks: { test: 'node -e "process.exit(0)"' },
      },
    },
  });
  const execState = {};
  try {
    const parent = makeParent(undefined, execState);
    const unknown = await rejection(dispatch(parent, { input: JSON.stringify({ checks: ["lint"] }) }, fixture.linkedA));
    assert.match(unknown.message, /unknown.*lint/i);
    assert.match(unknown.message, /pi-subagents-lean\.json/);

    const raw = await rejection(dispatch(parent, { input: JSON.stringify({ checks: ["npm test"] }) }, fixture.linkedA));
    assert.match(raw.message, /unknown.*npm test/i);

    const legacy = await rejection(dispatch(parent, { input: JSON.stringify({ gate: "npm test" }) }, fixture.linkedA));
    assert.match(legacy.message, /legacy.*gate/i);

    const nonRunner = await rejection(dispatch(parent, {
      subagent_type: "worker",
      input: JSON.stringify({ checks: ["test"] }),
    }, fixture.linkedA));
    assert.match(nonRunner.message, /runner-only|only runner/i);

    assert.equal(parent.calls.length, 0);

    const invalidHome = isolateHome({
      runnerGates: {
        [fixture.commonDir]: {
          defaults: ["missing"],
          checks: { test: "npm test" },
        },
      },
    });
    try {
      const invalid = makeParent(undefined, {});
      const error = await rejection(dispatch(invalid, {}, fixture.linkedA));
      assert.match(error.message, /default.*missing/i);
      assert.match(error.message, /pi-subagents-lean\.json/);
    } finally {
      invalidHome.restore();
    }

    const accepted = await dispatch(parent, {}, fixture.linkedB);
    assert.equal(accepted.details.gate.verdict, "passed");
    assert.deepEqual(accepted.details.gate.checks, ["test"]);
    assert.equal(parent.calls.length, 1);

    const exhausted = await rejection(dispatch(parent, {}, fixture.linkedA));
    assert.match(exhausted.message, /spawn budget exhausted/);
  } finally {
    home.restore();
  }
});

test("runner rejects isolation and delayed scheduling before admission and leaves no lease or budget", async () => {
  const fixture = createFixture();
  const marker = join(fixture.root, "forbidden-gate.txt");
  const home = isolateHome({
    maxSubagentSpawnsPerRun: 1,
    runnerGates: {
      [fixture.commonDir]: {
        defaults: ["test"],
        checks: { test: `node -e "require('fs').writeFileSync('${marker}','1')"` },
      },
    },
  });
  try {
    const parent = makeParent(undefined, {});
    for (const forbidden of [
      { input: JSON.stringify({ isolation: "worktree" }) },
      { input: JSON.stringify({ schedule: "+5m" }), run_in_background: true },
    ]) {
      const error = await rejection(dispatch(parent, forbidden, fixture.linkedA));
      assert.match(error.message, /runner.*(?:isolation|schedule)/i);
    }
    assert.equal(parent.calls.length, 0);
    assert.equal(existsSync(marker), false);

    const accepted = await dispatch(parent, {}, fixture.linkedA);
    assert.equal(accepted.details.gate.verdict, "passed");
    assert.equal(parent.calls.length, 1);
    assert.equal(existsSync(marker), true);
  } finally {
    home.restore();
  }
});

test("malformed, unreadable, and missing config produce path diagnostics and keep non-runner roles working", async () => {
  const fixture = createFixture();
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const malformed = isolateHome("{ not json");
    try {
      const parent = makeParent(undefined, {});
      assert.ok(warnings.some((line) => /malformed config/.test(line) && line.includes(malformed.configPath)));
      const worker = await dispatch(parent, { subagent_type: "worker" }, fixture.linkedA);
      assert.equal(worker.details.status, "completed");
      const error = await rejection(dispatch(parent, {}, fixture.linkedA));
      assert.match(error.message, /malformed config|unreadable|invalid/i);
      assert.ok(error.message.includes(malformed.configPath));
    } finally {
      malformed.restore();
    }

    const unreadable = isolateHome(undefined);
    try {
      mkdirSync(unreadable.configPath, { recursive: true });
      const parent = makeParent(undefined, {});
      const error = await rejection(dispatch(parent, {}, fixture.linkedA));
      assert.ok(error.message.includes(unreadable.configPath));
      assert.match(error.message, /malformed config|unreadable|EISDIR/i);
    } finally {
      unreadable.restore();
    }

    const missing = isolateHome(undefined);
    try {
      const parent = makeParent(undefined, {});
      const result = await dispatch(parent, {}, fixture.linkedA);
      assert.deepEqual(result.details.gate.checks, []);
      assert.equal(result.details.gate.verdict, "unverified");
    } finally {
      missing.restore();
    }
  } finally {
    console.warn = originalWarn;
  }
});

test("same-root runner stays busy until a real terminal event, then releases through every terminal path", async () => {
  const fixture = createFixture();
  const home = isolateHome({
    maxSubagentSpawnsPerRun: 8,
    runnerGates: {
      [fixture.commonDir]: { defaults: ["test"], checks: { test: 'node -e "process.exit(0)"' } },
    },
  });
  try {
    const state = {};
    const parent = makeParent(undefined, state);
    const first = await dispatch(parent, { run_in_background: true }, fixture.linkedA);
    assert.equal(first.details.status, "background");
    assert.equal(first.details.agentId, "agent-1");

    const busy = await rejection(dispatch(parent, {}, fixture.subdir));
    assert.match(busy.message, /busy/i);
    assert.ok(busy.message.includes(realpathSync(fixture.linkedA)));
    assert.equal(parent.calls.length, 1);

    parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
    await waitFor(() => state.appendEntries.some((entry) => entry.data?.agentId === "agent-1"));
    const second = await dispatch(parent, { run_in_background: true }, fixture.linkedA);
    assert.equal(second.details.agentId, "agent-2");

    parent.pi.events.emit("subagents:completed", { id: "agent-2", status: "completed" });
    await waitFor(() => state.appendEntries.some((entry) => entry.data?.agentId === "agent-2"));
    const third = await dispatch(parent, { run_in_background: true }, fixture.subdir);
    assert.equal(third.details.agentId, "agent-3");

    const lookedUp = await parent.facade.execute(
      "gate-result-3",
      { op: "result", agent_id: "agent-3" },
      undefined,
      undefined,
      { cwd: fixture.linkedA },
    );
    assert.equal(lookedUp.details.status, "completed");
    const fourth = await dispatch(parent, { run_in_background: true }, fixture.linkedA);
    assert.equal(fourth.details.agentId, "agent-4");

    parent.emit("session_shutdown", {});
    const fifth = await dispatch(parent, {}, fixture.linkedA);
    assert.equal(fifth.details.status, "completed");
  } finally {
    home.restore();
  }
});

test("distinct linked roots run concurrently with shared defaults; parallel same-root race admits one", async () => {
  const fixture = createFixture();
    const home = isolateHome({
      maxActiveWorkers: 2,
      maxSubagentSpawnsPerRun: 2,
      runnerGates: {
        [fixture.commonDir]: { defaults: ["test"], checks: { test: 'node -e "process.exit(0)"' } },
      },
    });
  try {
    const parent = makeParent(undefined, {});
    const [a, b] = await Promise.all([
      dispatch(parent, { run_in_background: true }, fixture.linkedA),
      dispatch(parent, { run_in_background: true }, fixture.linkedB),
    ]);
    assert.deepEqual(a.details.gate.checks, ["test"]);
    assert.deepEqual(b.details.gate.checks, ["test"]);
    assert.equal(parent.calls.length, 2);
    parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
    parent.pi.events.emit("subagents:completed", { id: "agent-2", status: "completed" });

    const raceHome = isolateHome({
      maxActiveWorkers: 2,
      maxSubagentSpawnsPerRun: 2,
      runnerGates: {
        [fixture.commonDir]: { defaults: ["test"], checks: { test: 'node -e "process.exit(0)"' } },
      },
    });
    try {
      const raceState = {};
      const raceParent = makeParent(undefined, raceState);
      const outcomes = await Promise.allSettled([
        dispatch(raceParent, { run_in_background: true }, fixture.linkedA),
        dispatch(raceParent, { run_in_background: true }, fixture.subdir),
      ]);
      const fulfilled = outcomes.filter((entry) => entry.status === "fulfilled");
      const rejected = outcomes.filter((entry) => entry.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.match(rejected[0].reason.message, /busy/i);
      assert.equal(raceParent.calls.length, 1);
      assert.equal(fulfilled[0].value.details.gate.verdict, "unverified");

      const id = fulfilled[0].value.details.agentId;
      raceParent.pi.events.emit("subagents:completed", { id, status: "completed" });
      await waitFor(() => raceState.appendEntries.some((entry) => entry.data?.agentId === id));
      await dispatch(raceParent, { run_in_background: true }, fixture.linkedA);
      const exhausted = await rejection(dispatch(raceParent, { run_in_background: true }, fixture.linkedB));
      assert.match(exhausted.message, /spawn budget exhausted/);
    } finally {
      raceHome.restore();
    }
  } finally {
    home.restore();
  }
});

test("parallel runners on distinct roots share maxActiveWorkers and a rejection consumes no budget", async () => {
  const fixture = createFixture();
  const home = isolateHome({
    maxActiveWorkers: 1,
    maxSubagentSpawnsPerRun: 2,
    runnerGates: {
      [fixture.commonDir]: { defaults: ["test"], checks: { test: 'node -e "process.exit(0)"' } },
    },
  });
  const hooks = {
    async onAgent({ nextId }) {
      await sleep(60);
      return {
        content: [{ type: "text", text: "ok" }],
        details: { status: "completed", agentId: nextId() },
      };
    },
  };
  try {
    const parent = makeParent(undefined, undefined, hooks);
    const outcomes = await Promise.allSettled([
      dispatch(parent, {}, fixture.linkedA),
      dispatch(parent, {}, fixture.linkedB),
    ]);
    const fulfilled = outcomes.filter((entry) => entry.status === "fulfilled");
    const rejected = outcomes.filter((entry) => entry.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason.message, /concurrency limit/i);
    assert.equal(parent.calls.length, 1, "rejected parallel runner never reached upstream");
    assert.equal(fulfilled[0].value.details.gate.verdict, "passed");

    const next = await dispatch(parent, {}, fixture.linkedA);
    assert.equal(next.details.gate.verdict, "passed");
    assert.equal(parent.calls.length, 2, "concurrency rejection consumed no budget");
    const exhausted = await rejection(dispatch(parent, {}, fixture.linkedB));
    assert.match(exhausted.message, /spawn budget exhausted/);
    assert.match(exhausted.message, /2\/2/);
  } finally {
    home.restore();
  }
});

test("git resolution failure rejects runner before dispatch and consumes no budget", async () => {
  const fixture = createFixture();
  const home = isolateHome({
    maxSubagentSpawnsPerRun: 1,
    runnerGates: {
      [fixture.commonDir]: { defaults: ["test"], checks: { test: 'node -e "process.exit(0)"' } },
    },
  });
  const originalPath = process.env.PATH;
  const emptyBin = join(fixture.root, "empty-bin");
  mkdirSync(emptyBin);
  try {
    const parent = makeParent(undefined, undefined);
    process.env.PATH = emptyBin;
    try {
      const error = await rejection(dispatch(parent, {}, fixture.linkedA));
      assert.match(error.message, /git/i);
      assert.match(error.message, /failed/i);
      assert.equal(parent.calls.length, 0);
    } finally {
      process.env.PATH = originalPath;
    }
    const result = await dispatch(parent, {}, fixture.linkedA);
    assert.deepEqual(result.details.gate.checks, ["test"]);
    assert.equal(result.details.gate.verdict, "passed");
  } finally {
    process.env.PATH = originalPath;
    home.restore();
  }
});

test("gateTimeoutMinutes resolves with warning fallback while help documents runner policy", async () => {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    assert.equal(DEFAULT_GATE_TIMEOUT_MINUTES, 10);
    assert.equal(resolveGateTimeoutMinutes({}), 10);
    assert.equal(resolveGateTimeoutMinutes({ gateTimeoutMinutes: 2.5 }), 2.5);
    assert.equal(resolveGateTimeoutMinutes({ gateTimeoutMinutes: 0 }), 10);
    assert.ok(warnings.some((line) => /invalid gateTimeoutMinutes/.test(line)));
  } finally {
    console.warn = originalWarn;
  }

  const home = isolateHome(undefined);
  try {
    const parent = makeParent(undefined, {});
    assert.equal("checks" in parent.facade.parameters.properties, false);
    assert.equal("gate" in parent.facade.parameters.properties, false);
    const help = await parent.facade.execute(
      "gate-help-run",
      { op: "help", input: "run" },
      undefined,
      undefined,
      { cwd: process.cwd() },
    );
    assert.match(help.content[0].text, /checks/);
    assert.match(help.content[0].text, /runnerGates/);
  } finally {
    home.restore();
  }
});

test("config path follows the default and custom Pi agent directories without fallback", async () => {
  const fixture = createFixture();
  const root = mkdtempSync(join(tmpdir(), "config-agent-dir-"));
  tempRoots.push(root);
  const previousHome = process.env.HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  const writeConfig = (agentDir, config) => {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "pi-subagents-lean.json"), typeof config === "string" ? config : JSON.stringify(config));
  };
  const gatePolicy = {
    runnerGates: {
      [fixture.commonDir]: { defaults: ["test"], checks: { test: 'node -e "process.exit(0)"' } },
    },
  };
  try {
    const defaultHome = join(root, "default-home");
    process.env.HOME = defaultHome;
    delete process.env.PI_CODING_AGENT_DIR;
    writeConfig(join(defaultHome, ".pi", "agent"), { maxSubagentSpawnsPerRun: 1, ...gatePolicy });
    const defaultParent = makeParent(undefined, {});
    const defaultRun = await dispatch(defaultParent, {}, fixture.linkedA);
    assert.deepEqual(defaultRun.details.gate.checks, ["test"]);
    assert.equal(defaultRun.details.gate.verdict, "passed");
    const defaultExhausted = await rejection(dispatch(defaultParent, {}, fixture.linkedB));
    assert.match(defaultExhausted.message, /spawn budget exhausted/);
    assert.match(defaultExhausted.message, /1\/1/);
    assert.deepEqual(warnings, []);

    const customHome = join(root, "custom-home");
    const customAgentDir = join(root, "custom-agent");
    const malformedDefaultPath = join(customHome, ".pi", "agent", "pi-subagents-lean.json");
    process.env.HOME = customHome;
    process.env.PI_CODING_AGENT_DIR = customAgentDir;
    writeConfig(join(customHome, ".pi", "agent"), "{ not json");
    writeConfig(customAgentDir, { maxActiveWorkers: 1, maxSubagentSpawnsPerRun: 2, ...gatePolicy });
    const hooks = {
      async onAgent({ nextId }) {
        await sleep(60);
        return {
          content: [{ type: "text", text: "ok" }],
          details: { status: "completed", agentId: nextId() },
        };
      },
    };
    const customParent = makeParent(undefined, undefined, hooks);
    const outcomes = await Promise.allSettled([
      dispatch(customParent, {}, fixture.linkedA),
      dispatch(customParent, {}, fixture.linkedB),
    ]);
    const fulfilled = outcomes.filter((entry) => entry.status === "fulfilled");
    const rejected = outcomes.filter((entry) => entry.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason.message, /concurrency limit/i);
    assert.equal(customParent.calls.length, 1);
    assert.equal(fulfilled[0].value.details.gate.verdict, "passed");
    const customSecond = await dispatch(customParent, {}, fixture.linkedA);
    assert.equal(customSecond.details.gate.verdict, "passed");
    const customExhausted = await rejection(dispatch(customParent, {}, fixture.linkedB));
    assert.match(customExhausted.message, /spawn budget exhausted/);
    assert.match(customExhausted.message, /2\/2/);
    assert.equal(warnings.some((line) => line.includes(malformedDefaultPath)), false);
    assert.deepEqual(warnings, []);

    process.env.HOME = join(root, "empty-home");
    delete process.env.PI_CODING_AGENT_DIR;
    const defaultWithoutConfig = makeParent(undefined, {});
    const noPolicy = await dispatch(defaultWithoutConfig, {}, fixture.linkedA);
    assert.deepEqual(noPolicy.details.gate.checks, []);
    assert.equal(noPolicy.details.gate.verdict, "unverified");
    assert.deepEqual(warnings, []);

    const defaultWithConfigHome = join(root, "default-with-config");
    process.env.HOME = defaultWithConfigHome;
    process.env.PI_CODING_AGENT_DIR = join(root, "empty-custom-agent");
    writeConfig(join(defaultWithConfigHome, ".pi", "agent"), { maxSubagentSpawnsPerRun: 1, ...gatePolicy });
    const isolatedParent = makeParent(undefined, {});
    const isolatedRun = await dispatch(isolatedParent, {}, fixture.linkedA);
    assert.deepEqual(isolatedRun.details.gate.checks, []);
    assert.equal(isolatedRun.details.gate.verdict, "unverified");
    const worker = await dispatch(isolatedParent, { subagent_type: "worker" }, fixture.linkedA);
    assert.equal(worker.details.status, "completed");
    assert.deepEqual(warnings, []);
  } finally {
    console.warn = originalWarn;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});
