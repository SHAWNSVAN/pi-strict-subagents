import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

function runProcess(command, args, options) {
  return new Promise((resolve) => {
    const proc = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let killed = false;
    let settled = false;
    const finish = (code, fallbackCode = 1) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
      resolve({ stdout, stderr, code: typeof code === "number" ? code : fallbackCode, killed });
    };
    const kill = () => {
      if (!killed) {
        killed = true;
        proc.kill("SIGTERM");
        setTimeout(() => proc.kill("SIGKILL"), 50);
      }
    };
    const timer = options.timeout > 0
      ? setTimeout(kill, options.timeout)
      : undefined;
    if (options.signal) {
      if (options.signal.aborted) kill();
      else options.signal.addEventListener("abort", kill, { once: true });
    }
    proc.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    proc.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    proc.on("error", (error) => {
      stderr += error.message;
      finish(1);
    });
    proc.on("close", (code) => finish(code ?? 0));
  });
}

function makeFakePi(execState = {}) {
  execState.calls ??= [];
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
    async exec(command, args, options = {}) {
      const entry = {
        command,
        args: [...args],
        cwd: options.cwd,
        timeout: options.timeout,
        signal: options.signal,
      };
      execState.calls.push(entry);
      if (command === "git") {
        if (execState.failGit) {
          return { stdout: "", stderr: "fatal: git unavailable", code: 128, killed: false };
        }
        if (execState.failWriteTree && args[0] === "write-tree") {
          return { stdout: "", stderr: "fatal: index unavailable", code: 128, killed: false };
        }
        return runProcess(command, args, options);
      }
      if (execState.onShell) {
        return execState.onShell({ command, args: [...args], options, entry });
      }
      return runProcess(command, args, options);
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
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

test("foreground gate runs in the linked worktree, checks baseline/final index, persists compact evidence, and hides checks from the child", async () => {
  const fixture = createFixture();
  const execState = {};
  const parent = makeParent(
    gateConfig(fixture, 'node -e "process.stdout.write(\'gate-pass-output\')"'),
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

  const gitCalls = execState.calls.filter((entry) => entry.command === "git");
  const writeTreeCalls = gitCalls.filter((entry) => entry.args[0] === "write-tree");
  assert.ok(writeTreeCalls.length >= 3, "baseline, post-child, and post-check git checks");
  assert.ok(writeTreeCalls.every((entry) => entry.cwd === realpathSync(fixture.linkedA)));
  const shellCalls = execState.calls.filter((entry) => entry.command !== "git");
  assert.equal(shellCalls.length, 1);
  assert.equal(shellCalls[0].cwd, realpathSync(fixture.linkedA));
  assert.ok(shellCalls[0].args.at(-1).includes('node -e "process.stdout.write(\'gate-pass-output\')"'));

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
  const execState = { onShell: async () => ({ stdout: "x".repeat(6000), stderr: "failure detail", code: 7, killed: false }) };
  const parent = makeParent(gateConfig(fixture, "failing-command"), execState);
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
  assert.equal(noChecksState.calls.filter((entry) => entry.command !== "git").length, 0);
});

test("missing baseline blocks launch before dispatch and consumes no budget", async () => {
  const fixture = createFixture();
  const execState = { failWriteTree: true };
  const parent = makeParent(gateConfig(fixture, 'node -e "process.exit(0)"', { maxSubagentSpawnsPerRun: 1 }), execState);
  await assert.rejects(() => dispatch(parent, {}, fixture.linkedA), /baseline|write-tree|index unavailable/i);
  assert.equal(parent.calls.length, 0);
  execState.failWriteTree = false;
  const result = await dispatch(parent, {}, fixture.linkedA);
  assert.equal(result.details.gate.verdict, "passed");
});

test("timeout, kill, and caller abort fail the gate visibly", async () => {
  const fragment = createFixture();
  const timeoutState = {
    onShell: ({ options }) => new Promise((resolve) => {
      assert.ok(options.timeout > 0);
      const timer = setTimeout(() => resolve({ stdout: "", stderr: "", code: 0, killed: true }), 30);
      options.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve({ stdout: "", stderr: "", code: 0, killed: true });
      }, { once: true });
    }),
  };
  const timeoutParent = makeParent(gateConfig(fragment, "slow", { gateTimeoutMinutes: 0.0005 }), timeoutState);
  const timeout = await dispatch(timeoutParent, {}, fragment.linkedA);
  assert.equal(timeout.details.gate.verdict, "failed");
  assert.equal(timeout.details.gate.results[0].verdict, "timeout");
  assert.equal(timeout.details.gate.results[0].timedOut, true);
  assert.equal(timeout.details.gate.results[0].killed, true);
  assert.equal(timeout.isError, true);
  assert.equal(timeout.details.status, "error");

  const killFixture = createFixture();
  const killParent = makeParent(
    gateConfig(killFixture, "killed"),
    { onShell: async () => ({ stdout: "ok", stderr: "", code: 0, killed: true }) },
  );
  const killed = await dispatch(killParent, {}, killFixture.linkedA);
  assert.equal(killed.details.gate.verdict, "failed");
  assert.equal(killed.details.gate.results[0].verdict, "killed");
  assert.equal(killed.details.gate.results[0].killed, true);
  assert.equal(killed.details.gate.results[0].exitCode, 0);
  assert.equal(killed.isError, true);

  const abortFixture = createFixture();
  const started = deferred();
  const abortState = {
    onShell: ({ options }) => new Promise((resolve) => {
      started.resolve();
      options.signal.addEventListener("abort", () => {
        resolve({ stdout: "", stderr: "", code: 0, killed: true });
      }, { once: true });
    }),
  };
  const abortParent = makeParent(gateConfig(abortFixture, "blocked"), abortState);
  const controller = new AbortController();
  const pending = dispatch(abortParent, {}, abortFixture.linkedA, controller.signal);
  await started.promise;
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
  const shellGate = deferred();
  const shellStarted = deferred();
  let shellCount = 0;
  const execState = {
    onShell: async () => {
      shellCount += 1;
      shellStarted.resolve();
      return shellGate.promise;
    },
  };
  const hooks = {};
  const parent = makeParent(gateConfig(fixture), execState, hooks);
  const first = await dispatch(parent, { run_in_background: true, name: "smoke" }, fixture.linkedA);
  assert.equal(first.details.status, "background");
  assert.equal(first.details.gate.verdict, "unverified");
  assert.deepEqual(first.details.gate.checks, ["test"]);
  assert.equal(first.details.agentId, "agent-1");
  await assert.rejects(() => dispatch(parent, {}, fixture.subdir), /busy/i);

  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  await shellStarted.promise;
  assert.equal(shellCount, 1);
  await assert.rejects(() => dispatch(parent, {}, fixture.subdir), /busy/i, "lease held until verdict");

  hooks.upstreamPi.sendMessage({
    customType: "subagent-notification",
    content: "<task-notification><task-id>agent-1</task-id>child done</task-notification>",
    display: true,
    details: { id: "agent-1", status: "completed", description: "run gate task" },
  }, { deliverAs: "steer", triggerTurn: true });
  assert.equal(execState.sent.length, 0, "early notice is held while gate runs");

  shellGate.resolve({ stdout: "", stderr: "", code: 0, killed: false });
  await waitFor(() => execState.sent.length === 1, "held notice is delivered after verdict");
  const notice = execState.sent[0].message;
  assert.equal(notice.details.gate.verdict, "passed");
  assert.match(notice.content, /Runner gate: passed/);

  const byId = await resultCall(parent, "agent-1", fixture.linkedA);
  assert.equal(byId.details.gate.verdict, "passed");
  assert.equal(shellCount, 1);

  const second = await dispatch(parent, { run_in_background: true, name: "smoke2" }, fixture.linkedA);
  assert.equal(second.details.agentId, "agent-2");
  parent.pi.events.emit("subagents:completed", { id: "agent-2", status: "completed" });
  await shellStarted.promise;
  const byHandle = await resultCall(parent, "smoke2", fixture.linkedA);
  assert.equal(byHandle.details.gate.verdict, "passed");
  assert.equal(shellCount, 2, "handle lookup shares the single gate execution");
  shellGate.resolve({ stdout: "", stderr: "", code: 0, killed: false });
});

test("result lookup before verdict cancels held outbox notice and queued lookup stays pending", async () => {
  const fixture = createFixture();
  const shellGate = deferred();
  const shellStarted = deferred();
  const execState = {
    onShell: async () => {
      shellStarted.resolve();
      return shellGate.promise;
    },
  };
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
  const parent = makeParent(gateConfig(fixture), execState, hooks);
  const spawn = await dispatch(parent, { run_in_background: true, name: "handle-one" }, fixture.linkedA);
  assert.equal(spawn.details.agentId, "agent-1");

  const queued = await resultCall(parent, "agent-1", fixture.linkedA);
  assert.equal(queued.details.status, "queued");
  assert.equal(queued.details.gate.verdict, "unverified");
  assert.equal(execState.calls.filter((entry) => entry.command !== "git").length, 0);

  terminal = true;
  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  await shellStarted.promise;
  hooks.upstreamPi.sendMessage({
    customType: "subagent-notification",
    content: "<task-notification><task-id>agent-1</task-id>child done</task-notification>",
    display: true,
    details: { id: "agent-1", status: "completed", description: "run gate task" },
  }, { deliverAs: "steer", triggerTurn: true });
  assert.equal(execState.sent.length, 0);

  const lookup = resultCall(parent, "handle-one", fixture.linkedA);
  await new Promise((resolve) => setTimeout(resolve, 0));
  shellGate.resolve({ stdout: "", stderr: "", code: 0, killed: false });
  const consumed = await lookup;
  assert.equal(consumed.details.gate.verdict, "passed");
  assert.equal(execState.sent.length, 0, "result lookup cancelled the held outbox notice");
});

test("mixed background batch waits for slow runner gate and decorates every detail once", async () => {
  const fixture = createFixture();
  const shellGate = deferred();
  const shellStarted = deferred();
  const execState = {
    onShell: async () => {
      shellStarted.resolve();
      return shellGate.promise;
    },
  };
  const hooks = {};
  const parent = makeParent(gateConfig(fixture), execState, hooks);
  await dispatch(parent, { run_in_background: true }, fixture.linkedA);
  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  await shellStarted.promise;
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
  shellGate.resolve({ stdout: "bad", stderr: "gate broke", code: 2, killed: false });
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
  const shellGate = deferred();
  const shellStarted = deferred();
  const execState = {
    onShell: async () => {
      shellStarted.resolve();
      return shellGate.promise;
    },
  };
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
  const parent = makeParent(gateConfig(fixture), execState, hooks);
  await dispatch(parent, { run_in_background: true }, fixture.linkedA);
  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  await shellStarted.promise;
  let settled = false;
  const settlePromise = Promise.resolve(
    parent.emit("agent_before_settle", { entries: [], outcome: "completed" }, { mode: "print" }),
  ).then((value) => {
    settled = true;
    return value;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled, false, "headless settle waits for gate");
  shellGate.resolve({ stdout: "", stderr: "", code: 0, killed: false });
  const result = await settlePromise;
  const entry = result.entries.find((item) => item.customType === "subagent-notification");
  assert.equal(entry.details.gate.verdict, "passed");
  assert.match(entry.content, /Runner gate: passed/);
  assert.match(entry.content, /child done/);
});
