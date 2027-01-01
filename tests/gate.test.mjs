import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const extensionModule = await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)));
const { createSubagentsFacade, RUNNER_GATE_ENTRY_TYPE } = extensionModule;

const tempRoots = [];
process.on("exit", () => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});
const isolatedHome = mkdtempSync(join(tmpdir(), "gate-home-"));
tempRoots.push(isolatedHome);
process.env.HOME = isolatedHome;
process.env.PI_CODING_AGENT_DIR = join(isolatedHome, "pi-agent");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "gate-wt-"));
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

function makeFakePi(execState = {}) {
  execState.sent ??= [];
  execState.appendEntries ??= [];
  execState.branchEntries ??= [];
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
    sendMessage(message, options) {
      execState.sent.push({ message, options });
    },
    appendEntry(customType, data) {
      execState.appendEntries.push({ customType, data });
    },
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
      const results = [];
      for (const handler of handlers.get(event) ?? []) results.push(handler(...args));
      return results.length <= 1 ? results[0] : results;
    },
  };
}

function makeFakeUpstream(calls = [], hooks = {}) {
  let seq = 0;
  return (pi) => {
    hooks.upstreamPi = pi;
    if (hooks.beforeSettle) pi.on("agent_before_settle", hooks.beforeSettle);
    const agentParameters = Type.Object({
      prompt: Type.String(),
      description: Type.String(),
      subagent_type: Type.String(),
      run_in_background: Type.Optional(Type.Boolean()),
      inherit_context: Type.Optional(Type.Boolean()),
      resume: Type.Optional(Type.String()),
      name: Type.Optional(Type.String()),
    });
    const resultParameters = Type.Object({
      agent_id: Type.String(),
      wait: Type.Optional(Type.Boolean()),
      verbose: Type.Optional(Type.Boolean()),
    });
    const steerParameters = Type.Object({
      agent_id: Type.String(),
      message: Type.String(),
    });
    for (const name of ["Agent", "get_subagent_result", "steer_subagent"]) {
      const parameters = name === "Agent"
        ? agentParameters
        : name === "get_subagent_result"
          ? resultParameters
          : steerParameters;
      pi.registerTool({
        name,
        description: name,
        parameters,
        async execute(callId, params, signal, onUpdate, ctx) {
          calls.push({ name, callId, params, signal, onUpdate, ctx });
          if (name === "Agent" && hooks.onAgent) {
            return hooks.onAgent({ callId, params, signal, onUpdate, ctx, nextId: () => `agent-${++seq}` });
          }
          if (name === "Agent") {
            const id = `agent-${++seq}`;
            if (params.run_in_background) {
              return {
                content: [{ type: "text", text: `background ${id}` }],
                details: { status: "background", agentId: id },
              };
            }
            return {
              content: [{ type: "text", text: "child ok" }],
              details: { status: "completed", agentId: id },
            };
          }
          if (name === "get_subagent_result") {
            if (hooks.onResult) return hooks.onResult({ callId, params, signal, ctx });
            return {
              content: [{ type: "text", text: "done" }],
              details: { status: "completed", agentId: params.agent_id },
            };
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
  return { ...env, execState, facade: env.tools[0], calls };
}

let callSeq = 0;
function dispatch(parent, overrides = {}, cwd, signal) {
  return parent.facade.execute(`gate-call-${++callSeq}`, {
    op: "run",
    prompt: "Run the gate task",
    description: "run gate task",
    subagent_type: "runner",
    ...overrides,
  }, signal, undefined, { cwd });
}

function resultCall(parent, agentId, cwd = process.cwd()) {
  return parent.facade.execute(`gate-result-${++callSeq}`, {
    op: "result",
    agent_id: agentId,
  }, undefined, undefined, { cwd });
}

async function waitFor(check, message = "condition not met") {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(check(), message);
}

function gateConfig(fixture, command = 'node -e "process.exit(0)"', extra = {}) {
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

function controlledCommand(dir, name, options) {
  const scriptPath = join(dir, `${name}.cjs`);
  writeFileSync(scriptPath, `
const fs = require("node:fs");
const marker = ${JSON.stringify(options.marker)};
if (marker) fs.appendFileSync(marker, "started\\n");
const release = ${JSON.stringify(options.release)};
const deadline = Date.now() + 8000;
const timer = setInterval(() => {
  if (fs.existsSync(release) || Date.now() > deadline) {
    clearInterval(timer);
    const stdout = ${JSON.stringify(options.stdout ?? "")};
    const stderr = ${JSON.stringify(options.stderr ?? "")};
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    process.exit(${options.exitCode ?? 0});
  }
}, 10);
`);
  return `node ${JSON.stringify(scriptPath)}`;
}

function startedLines(marker) {
  return existsSync(marker)
    ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length
    : 0;
}

test("foreground gate runs in the linked worktree, checks baseline/final index, persists compact evidence, and hides checks from the child", async () => {
  const fixture = createFixture();
  const marker = join(fixture.root, "foreground-ran.txt");
  const execState = {};
  const parent = makeParent(
    gateConfig(fixture, `node -e "require('fs').writeFileSync('${marker}','ran'); process.stdout.write('gate-pass-output')"`),
    execState,
  );
  let childResult;
  const result = await dispatch(parent, {
    prompt: "Do the task",
    input: JSON.stringify({ checks: ["test"] }),
  }, fixture.subdir);
  childResult = result.content.map((entry) => entry.text).join("\n");
  assert.equal(result.details.status, "completed");
  assert.equal(result.isError, undefined);
  assert.equal(result.details.gate.verdict, "passed");
  assert.deepEqual(result.details.gate.checks, ["test"]);
  assert.equal(result.details.gate.worktreeRoot, realpathSync(fixture.linkedA));
  assert.equal(result.details.gate.index.conclusion, "unchanged");
  assert.equal(result.details.gate.index.unchanged, true);
  assert.equal(result.details.gate.index.baseline, result.details.gate.index.final);
  assert.equal(result.details.gate.results.length, 1);
  assert.equal(result.details.gate.results[0].verdict, "passed");
  assert.equal(result.details.gate.results[0].exitCode, 0);
  assert.match(childResult, /child ok/);
  assert.match(childResult, /Runner gate: passed/);

  assert.equal(readFileSync(marker, "utf8"), "ran");
  assert.equal(existsSync(join(fixture.subdir, "foreground-ran.txt")), false, "check ran in the worktree root");

  assert.equal(parent.calls.length, 1);
  assert.equal("checks" in parent.calls[0].params, false);
  assert.equal("gate" in parent.calls[0].params, false);
  assert.equal(JSON.stringify(parent.calls[0].params).includes("gate-pass-output"), false);
  assert.equal(parent.calls[0].params.prompt, "Do the task");

  const persisted = execState.appendEntries.find((entry) => entry.customType === RUNNER_GATE_ENTRY_TYPE);
  assert.ok(persisted);
  assert.equal(persisted.data.agentId, result.details.agentId);
  assert.equal(persisted.data.verdict, "passed");
  assert.deepEqual(persisted.data.checks, ["test"]);
  assert.equal(persisted.data.index.conclusion, "unchanged");
  assert.equal(JSON.stringify(persisted.data).includes("gate-pass-output"), false);
  assert.equal(JSON.stringify(persisted.data).includes("output"), false);
});

test("failing foreground check retains child output, marks error, bounds visible output, and never puts logs in receipts", async () => {
  const fixture = createFixture();
  const execState = {};
  const parent = makeParent(
    gateConfig(fixture, `node -e "process.stdout.write('x'.repeat(6000)); process.stderr.write('failure detail'); process.exit(7)"`),
    execState,
  );
  const result = await dispatch(parent, {}, fixture.linkedA);
  const text = result.content.map((entry) => entry.text).join("\n");
  assert.equal(result.isError, true);
  assert.equal(result.details.status, "error");
  assert.equal(result.details.gate.verdict, "failed");
  assert.equal(result.details.gate.results[0].verdict, "failed");
  assert.equal(result.details.gate.results[0].exitCode, 7);
  assert.match(result.details.error, /runner gate failed/);
  assert.match(text, /child ok/);
  assert.match(text, /Runner gate: failed/);
  assert.match(text, /failure detail/);
  assert.ok(text.length < 3000, "visible output is bounded");
  assert.equal(JSON.stringify(result.details.gate).includes("failure detail"), false);
  assert.equal(JSON.stringify(result.details.gate).includes("x".repeat(100)), false);
  const persisted = execState.appendEntries.find((entry) => entry.customType === RUNNER_GATE_ENTRY_TYPE);
  assert.equal(JSON.stringify(persisted.data).includes("failure detail"), false);
  assert.equal(JSON.stringify(persisted.data).includes("output"), false);
});

test("staged-index change fails even when checks pass, and index is checked without selected commands", async () => {
  const fixture = createFixture();
  const execState = {};
  const hooks = {
    onAgent({ nextId }) {
      writeFileSync(join(fixture.linkedA, "staged.txt"), "changed\n");
      git(fixture.linkedA, ["add", "staged.txt"]);
      return {
        content: [{ type: "text", text: "child staged a file" }],
        details: { status: "completed", agentId: nextId() },
      };
    },
  };
  const parent = makeParent(gateConfig(fixture), execState, hooks);
  const result = await dispatch(parent, {}, fixture.linkedA);
  assert.equal(result.isError, true);
  assert.equal(result.details.gate.verdict, "failed");
  assert.equal(result.details.gate.index.conclusion, "changed");
  assert.equal(result.details.gate.index.unchanged, false);
  assert.match(result.details.error, /staged index changed/);
  assert.match(result.content.map((entry) => entry.text).join("\n"), /child staged a file/);

  const noChecksFixture = createFixture();
  const noChecksState = {};
  const noChecksHooks = {
    onAgent({ nextId }) {
      writeFileSync(join(noChecksFixture.linkedA, "staged.txt"), "changed\n");
      git(noChecksFixture.linkedA, ["add", "staged.txt"]);
      return {
        content: [{ type: "text", text: "child" }],
        details: { status: "completed", agentId: nextId() },
      };
    },
  };
  const noChecksParent = makeParent({}, noChecksState, noChecksHooks);
  const noChecks = await dispatch(noChecksParent, {}, noChecksFixture.linkedA);
  assert.equal(noChecks.isError, true);
  assert.deepEqual(noChecks.details.gate.checks, []);
  assert.equal(noChecks.details.gate.verdict, "failed");
  assert.equal(noChecks.details.gate.index.conclusion, "changed");
});

test("missing baseline blocks launch before dispatch and consumes no budget", async () => {
  const fixture = createFixture();
  const gitDir = realpathSync(git(fixture.linkedA, ["rev-parse", "--absolute-git-dir"]));
  const indexPath = join(gitDir, "index");
  rmSync(indexPath);
  mkdirSync(indexPath);
  const parent = makeParent(gateConfig(fixture, 'node -e "process.exit(0)"', { maxSubagentSpawnsPerRun: 1 }), {});
  try {
    await assert.rejects(() => dispatch(parent, {}, fixture.linkedA), /baseline|write-tree|index unavailable/i);
    assert.equal(parent.calls.length, 0);
  } finally {
    rmSync(indexPath, { recursive: true, force: true });
  }
  git(fixture.linkedA, ["read-tree", "HEAD"]);
  const result = await dispatch(parent, {}, fixture.linkedA);
  assert.equal(result.details.gate.verdict, "passed");
});

test("timeout, signal termination, and caller abort fail the gate visibly", async () => {
  const fragment = createFixture();
  const timeoutParent = makeParent(
    gateConfig(fragment, 'node -e "setTimeout(()=>{}, 5000)"', { gateTimeoutMinutes: 0.002 }),
    {},
  );
  const timeout = await dispatch(timeoutParent, {}, fragment.linkedA);
  assert.equal(timeout.details.gate.verdict, "failed");
  assert.equal(timeout.details.gate.results[0].verdict, "timeout");
  assert.equal(timeout.details.gate.results[0].timedOut, true);
  assert.equal(timeout.details.gate.results[0].killed, true);
  assert.equal(timeout.isError, true);
  assert.equal(timeout.details.status, "error");

  const killFixture = createFixture();
  const killParent = makeParent(gateConfig(killFixture, "kill -TERM $$"), {});
  const killed = await dispatch(killParent, {}, killFixture.linkedA);
  assert.equal(killed.details.gate.verdict, "failed");
  assert.equal(killed.details.gate.results[0].verdict, "killed");
  assert.equal(killed.details.gate.results[0].signal, "SIGTERM");
  assert.equal(killed.details.gate.results[0].exitCode, null);
  assert.equal(killed.details.gate.results[0].killed, true);
  assert.equal(killed.details.gate.results[0].timedOut, false);
  assert.equal(killed.isError, true);

  const abortFixture = createFixture();
  const marker = join(abortFixture.root, "abort-started.txt");
  const abortParent = makeParent(
    gateConfig(abortFixture, `node -e "require('fs').writeFileSync('${marker}','1'); setTimeout(()=>{}, 5000)"`),
    {},
  );
  const controller = new AbortController();
  const pending = dispatch(abortParent, {}, abortFixture.linkedA, controller.signal);
  await waitFor(() => existsSync(marker), "gate command did not start");
  controller.abort();
  const aborted = await pending;
  assert.equal(aborted.details.gate.verdict, "failed");
  assert.equal(aborted.details.gate.results[0].verdict, "aborted");
  assert.equal(aborted.details.gate.results[0].interrupted, true);
  assert.equal(aborted.isError, true);
});

test("unavailable baseline leaves lease free and foreground child error is preserved even when gate passes", async () => {
  const fixture = createFixture();
  const hooks = {
    onAgent({ nextId }) {
      return {
        isError: true,
        content: [{ type: "text", text: "child failed: boom" }],
        details: { status: "error", error: "child boom", agentId: nextId() },
      };
    },
  };
  const parent = makeParent(gateConfig(fixture), {}, hooks);
  const result = await dispatch(parent, {}, fixture.linkedA);
  assert.equal(result.isError, true);
  assert.equal(result.details.status, "error");
  assert.equal(result.details.error, "child boom");
  assert.equal(result.details.gate.verdict, "passed");
  assert.match(result.content.map((entry) => entry.text).join("\n"), /child failed: boom/);
  assert.match(result.content.map((entry) => entry.text).join("\n"), /Runner gate: passed/);
});

test("background gate holds notices through verdict, shares one execution with result by ID and handle, and releases only after verdict", async () => {
  const fixture = createFixture();
  const marker = join(fixture.root, "bg-started.txt");
  const release = join(fixture.root, "bg-release.txt");
  const command = controlledCommand(fixture.root, "bg-gate", { marker, release });
  const hooks = {};
  const execState = {};
  const parent = makeParent(gateConfig(fixture, command), execState, hooks);
  const first = await dispatch(parent, { run_in_background: true, name: "smoke" }, fixture.linkedA);
  assert.equal(first.details.status, "background");
  assert.equal(first.details.gate.verdict, "unverified");
  assert.deepEqual(first.details.gate.checks, ["test"]);
  assert.equal(first.details.agentId, "agent-1");
  await assert.rejects(() => dispatch(parent, {}, fixture.subdir), /busy/i);

  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  await waitFor(() => startedLines(marker) === 1, "gate command did not start");
  await assert.rejects(() => dispatch(parent, {}, fixture.subdir), /busy/i, "lease held until verdict");

  hooks.upstreamPi.sendMessage({
    customType: "subagent-notification",
    content: "<task-notification><task-id>agent-1</task-id>child done</task-notification>",
    display: true,
    details: { id: "agent-1", status: "completed", description: "run gate task" },
  }, { deliverAs: "steer", triggerTurn: true });
  assert.equal(execState.sent.length, 0, "early notice is held while gate runs");

  writeFileSync(release, "go");
  await waitFor(() => execState.sent.length === 1, "held notice is delivered after verdict");
  const notice = execState.sent[0].message;
  assert.equal(notice.details.gate.verdict, "passed");
  assert.match(notice.content, /Runner gate: passed/);

  const byId = await resultCall(parent, "agent-1", fixture.linkedA);
  assert.equal(byId.details.gate.verdict, "passed");
  assert.equal(startedLines(marker), 1, "results share the single gate execution");

  const second = await dispatch(parent, { run_in_background: true, name: "smoke2" }, fixture.linkedA);
  assert.equal(second.details.agentId, "agent-2");
  parent.pi.events.emit("subagents:completed", { id: "agent-2", status: "completed" });
  await waitFor(() => startedLines(marker) === 2, "second gate command did not start");
  const byHandle = await resultCall(parent, "smoke2", fixture.linkedA);
  assert.equal(byHandle.details.gate.verdict, "passed");
  assert.equal(startedLines(marker), 2, "handle lookup shares the single gate execution");
});

test("result lookup before verdict cancels held outbox notice and queued lookup stays pending", async () => {
  const fixture = createFixture();
  const marker = join(fixture.root, "lookup-started.txt");
  const release = join(fixture.root, "lookup-release.txt");
  const command = controlledCommand(fixture.root, "lookup-gate", { marker, release });
  let terminal = false;
  const hooks = {
    onResult({ params }) {
      if (!terminal) {
        return { content: [{ type: "text", text: "running" }], details: { status: "queued", agentId: "agent-1" } };
      }
      return {
        content: [{ type: "text", text: "child done" }],
        details: { status: "completed", agentId: params.agent_id === "handle-one" ? "agent-1" : params.agent_id },
      };
    },
  };
  const execState = {};
  const parent = makeParent(gateConfig(fixture, command), execState, hooks);
  const spawn = await dispatch(parent, { run_in_background: true, name: "handle-one" }, fixture.linkedA);
  assert.equal(spawn.details.agentId, "agent-1");

  const queued = await resultCall(parent, "agent-1", fixture.linkedA);
  assert.equal(queued.details.status, "queued");
  assert.equal(queued.details.gate.verdict, "unverified");
  assert.equal(existsSync(marker), false, "gate did not run before terminal state");

  terminal = true;
  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  await waitFor(() => existsSync(marker), "gate command did not start");
  hooks.upstreamPi.sendMessage({
    customType: "subagent-notification",
    content: "<task-notification><task-id>agent-1</task-id>child done</task-notification>",
    display: true,
    details: { id: "agent-1", status: "completed", description: "run gate task" },
  }, { deliverAs: "steer", triggerTurn: true });
  assert.equal(execState.sent.length, 0);

  const lookup = resultCall(parent, "handle-one", fixture.linkedA);
  await new Promise((resolve) => setTimeout(resolve, 0));
  writeFileSync(release, "go");
  const consumed = await lookup;
  assert.equal(consumed.details.gate.verdict, "passed");
  assert.equal(execState.sent.length, 0, "result lookup cancelled the held outbox notice");
});

test("mixed background batch waits for slow runner gate and decorates every detail once", async () => {
  const fixture = createFixture();
  const marker = join(fixture.root, "mixed-started.txt");
  const release = join(fixture.root, "mixed-release.txt");
  const command = controlledCommand(fixture.root, "mixed-gate", {
    marker,
    release,
    exitCode: 2,
    stdout: "bad",
    stderr: "gate broke",
  });
  const hooks = {};
  const execState = {};
  const parent = makeParent(gateConfig(fixture, command), execState, hooks);
  await dispatch(parent, { run_in_background: true }, fixture.linkedA);
  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  await waitFor(() => existsSync(marker), "gate command did not start");
  hooks.upstreamPi.sendMessage({
    customType: "subagent-notification",
    content: "2 background tasks finished.",
    display: true,
    details: {
      id: "worker-9",
      status: "completed",
      description: "worker finished",
      others: [{ id: "agent-1", status: "completed", description: "runner finished" }],
    },
  }, { deliverAs: "steer", triggerTurn: true });
  assert.equal(execState.sent.length, 0);
  writeFileSync(release, "go");
  await waitFor(() => execState.sent.length === 1, "mixed notice delivered after verdict");
  const details = execState.sent[0].message.details;
  assert.equal(details.id, "worker-9");
  assert.equal(details.others[0].id, "agent-1");
  assert.equal(details.others[0].gate.verdict, "failed");
  assert.equal(details.others[0].status, "error");
  assert.match(execState.sent[0].message.content, /Runner gate agent-1: Runner gate: failed/);
});

test("headless agent_before_settle waits for early completion and late gate verdict", async () => {
  const fixture = createFixture();
  const marker = join(fixture.root, "headless-started.txt");
  const release = join(fixture.root, "headless-release.txt");
  const command = controlledCommand(fixture.root, "headless-gate", { marker, release });
  const hooks = {
    beforeSettle(event) {
      return {
        entries: [
          ...event.entries,
          {
            type: "custom_message",
            customType: "subagent-notification",
            content: "<task-notification><task-id>agent-1</task-id>child done</task-notification>",
            display: true,
            details: { id: "agent-1", status: "completed", description: "runner finished" },
          },
        ],
        continue: true,
      };
    },
  };
  const execState = {};
  const parent = makeParent(gateConfig(fixture, command), execState, hooks);
  await dispatch(parent, { run_in_background: true }, fixture.linkedA);
  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  await waitFor(() => existsSync(marker), "gate command did not start");
  let settled = false;
  const settlePromise = Promise.resolve(
    parent.emit("agent_before_settle", { entries: [], outcome: "completed" }, { mode: "print" }),
  ).then((value) => {
    settled = true;
    return value;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled, false, "headless settle waits for gate");
  writeFileSync(release, "go");
  const result = await settlePromise;
  const entry = result.entries.find((item) => item.customType === "subagent-notification");
  assert.equal(entry.details.gate.verdict, "passed");
  assert.match(entry.content, /Runner gate: passed/);
  assert.match(entry.content, /child done/);
});

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("escaped grandchild holding stdout does not keep the gate, its lease, or unrelated leases held", async () => {
  const fixture = createFixture();
  const quickFile = join(fixture.root, "quick.flag");
  const pidFile = join(fixture.root, "escaped.pid");
  const holdMarker = join(fixture.root, "hold-started.txt");
  const holdRelease = join(fixture.root, "hold-release.txt");
  const scriptPath = join(fixture.root, "escaped-stdout.cjs");
  writeFileSync(scriptPath, `
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const quickFile = ${JSON.stringify(quickFile)};
const pidFile = ${JSON.stringify(pidFile)};
const holdMarker = ${JSON.stringify(holdMarker)};
const holdRelease = ${JSON.stringify(holdRelease)};
if (path.basename(process.cwd()) === "linked-b") {
  fs.appendFileSync(holdMarker, "started\\n");
  const timer = setInterval(() => {
    if (fs.existsSync(holdRelease)) {
      clearInterval(timer);
      process.stdout.write("released");
      process.exit(0);
    }
  }, 10);
} else if (fs.existsSync(quickFile)) {
  process.stdout.write("quick-ok");
  process.exit(0);
} else {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 5000)"], {
    stdio: ["ignore", "inherit", "inherit"],
    detached: true,
  });
  fs.writeFileSync(pidFile, String(child.pid));
  child.unref();
  process.stdout.write("parent-exit");
  process.exit(0);
}
`);
  const command = `node ${JSON.stringify(scriptPath)}`;
  const parent = makeParent(gateConfig(fixture, command, { gateTimeoutMinutes: 0.005 }), {});
  let escapedPid;
  try {
    const held = await dispatch(parent, { run_in_background: true }, fixture.linkedB);
    assert.equal(held.details.status, "background");
    const heldId = held.details.agentId;
    assert.equal(typeof heldId, "string");

    const started = Date.now();
    const timedOut = await dispatch(parent, {}, fixture.linkedA);
    const elapsedMs = Date.now() - started;
    escapedPid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : undefined;
    assert.equal(timedOut.details.gate.verdict, "failed");
    assert.equal(timedOut.details.gate.results[0].verdict, "timeout");
    assert.equal(timedOut.details.gate.results[0].timedOut, true);
    assert.equal(timedOut.details.gate.results[0].killed, true);
    assert.ok(elapsedMs < 3000, `gate should settle without waiting for pipe close, took ${elapsedMs}ms`);
    assert.ok(escapedPid && processAlive(escapedPid), "escaped grandchild should still be alive when the gate returns");

    writeFileSync(quickFile, "1");
    const next = await dispatch(parent, {}, fixture.linkedA);
    assert.equal(next.details.gate.verdict, "passed");
    assert.equal(next.details.gate.results[0].verdict, "passed");

    await assert.rejects(() => dispatch(parent, {}, fixture.linkedB), /busy/i);

    parent.pi.events.emit("subagents:completed", { id: heldId, status: "completed" });
    await waitFor(() => existsSync(holdMarker), "held runner gate did not start");
    writeFileSync(holdRelease, "go");
    const other = await resultCall(parent, heldId, fixture.linkedB);
    assert.equal(other.details.gate.verdict, "passed");
  } finally {
    if (escapedPid) {
      try { process.kill(escapedPid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
});

test("normal completion and default gate timeout still wait for stdout close and release the lease", async () => {
  const fixture = createFixture();
  const scriptPath = join(fixture.root, "delayed-close.cjs");
  writeFileSync(scriptPath, `
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 400)"], {
  stdio: ["ignore", "inherit", "inherit"],
});
child.unref();
process.stdout.write("normal-ok");
process.exit(0);
`);
  const command = `node ${JSON.stringify(scriptPath)}`;
  const parent = makeParent(gateConfig(fixture, command), {});

  const started = Date.now();
  const result = await dispatch(parent, {}, fixture.linkedA);
  const elapsedMs = Date.now() - started;
  assert.equal(result.details.gate.verdict, "passed");
  assert.equal(result.details.gate.results[0].verdict, "passed");
  assert.equal(result.details.gate.results[0].exitCode, 0);
  assert.ok(elapsedMs >= 350, `normal gate should wait for stdout close, took ${elapsedMs}ms`);

  const next = await dispatch(parent, {}, fixture.linkedA);
  assert.equal(next.details.gate.verdict, "passed");
});
