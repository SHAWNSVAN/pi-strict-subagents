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
const isolatedHome = mkdtempSync(join(tmpdir(), "gate-recovery-home-"));
tempRoots.push(isolatedHome);
process.env.HOME = isolatedHome;
process.env.PI_CODING_AGENT_DIR = join(isolatedHome, "pi-agent");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "gate-recovery-wt-"));
  tempRoots.push(root);
  const main = join(root, "main");
  const linkedA = join(root, "linked-a");
  mkdirSync(main);
  git(main, ["init", "-q"]);
  writeFileSync(join(main, "README.md"), "fixture\n");
  git(main, ["add", "."]);
  git(main, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"]);
  git(main, ["worktree", "add", "-q", "--detach", linkedA]);
  const commonDir = realpathSync(git(main, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  return { root, main, linkedA, commonDir };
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
    sendMessage(message, options) { execState.sent.push({ message, options }); },
    appendEntry(customType, data) { execState.appendEntries.push({ customType, data }); },
    events: {
      on(channel, handler) {
        const list = eventHandlers.get(channel) ?? [];
        list.push(handler);
        eventHandlers.set(channel, list);
        return () => {};
      },
      off() {},
      removeListener() {},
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
    const steerParameters = Type.Object({ agent_id: Type.String(), message: Type.String() });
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
              content: [{ type: "text", text: "Agent not found" }],
              details: undefined,
            };
          }
          return { content: [{ type: "text", text: "steered" }] };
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
function resultCall(parent, agentId, cwd) {
  const ctx = {
    cwd,
    sessionManager: { getBranch: () => parent.execState.branchEntries },
  };
  return parent.facade.execute(`recovery-result-${++callSeq}`, {
    op: "result",
    agent_id: agentId,
  }, undefined, undefined, ctx);
}

function gateConfig(fixture, command = 'node -e "process.exit(0)"') {
  return {
    runnerGates: {
      [fixture.commonDir]: {
        defaults: ["test"],
        checks: { test: command },
      },
    },
  };
}

function recordEntry(overrides = {}) {
  return {
    type: "custom",
    customType: "subagents:record",
    data: {
      id: "agent-1",
      type: "runner",
      description: "run gate task",
      status: "completed",
      result: "child ok",
      startedAt: 1,
      completedAt: 2,
      handle: "handle-one",
      alias: "alias-one",
      background: true,
      ...overrides,
    },
  };
}

function savedResult(agentId, status = "completed") {
  return {
    content: [{ type: "text", text: "saved child result" }],
    details: { status, agentId, description: "run gate task" },
  };
}

async function waitFor(check, message = "condition not met") {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(check(), message);
}

function passedReceipt(overrides = {}) {
  return {
    agentId: "agent-1",
    callId: "recovery-call",
    verdict: "passed",
    checks: ["test"],
    worktreeRoot: "/tmp/worktree",
    startedAt: 1,
    completedAt: 2,
    durationMs: 1,
    index: { baseline: "abc", final: "abc", unchanged: true, conclusion: "unchanged" },
    results: [{
      name: "test",
      verdict: "passed",
      exitCode: 0,
      signal: null,
      killed: false,
      timedOut: false,
      interrupted: false,
      durationMs: 1,
    }],
    ...overrides,
  };
}

async function dispatchForeground(fixture, execState, config = gateConfig(fixture)) {
  const parent = makeParent(config, execState);
  const result = await parent.facade.execute(`recovery-run-${++callSeq}`, {
    op: "run",
    prompt: "Run the gate task",
    description: "run gate task",
    subagent_type: "runner",
  }, undefined, undefined, { cwd: fixture.linkedA });
  return { parent, result };
}

test("reload restores a passing runner gate receipt by ID and handle without running the gate again", async () => {
  const fixture = createFixture();
  const marker = join(fixture.root, "reload-gate-ran.txt");
  const config = gateConfig(fixture, `node -e "require('fs').appendFileSync('${marker}','x')"`);
  const first = {};
  const { result, parent: firstParent } = await dispatchForeground(fixture, first, config);
  assert.equal(result.details.gate.verdict, "passed");
  assert.equal(readFileSync(marker, "utf8"), "x");
  const persisted = first.appendEntries.find((entry) => entry.customType === RUNNER_GATE_ENTRY_TYPE);
  assert.ok(persisted, "gate receipt was persisted");
  rmSync(marker);

  const branchEntries = [
    recordEntry({ id: result.details.agentId }),
    { type: "custom", customType: RUNNER_GATE_ENTRY_TYPE, data: persisted.data },
  ];
  const reloadState = { branchEntries };
  const reloadParent = makeParent(gateConfig(fixture), reloadState, {
    onResult({ params }) {
      const id = params.agent_id === "handle-one" ? result.details.agentId : params.agent_id;
      return savedResult(id);
    },
  });

  const byId = await resultCall(reloadParent, result.details.agentId, fixture.linkedA);
  assert.equal(byId.details.gate.verdict, "passed");
  assert.match(byId.content.map((entry) => entry.text).join("\n"), /Runner gate: passed/);
  assert.equal(byId.isError, undefined);

  const byHandle = await resultCall(reloadParent, "handle-one", fixture.linkedA);
  assert.equal(byHandle.details.gate.verdict, "passed");
  assert.equal(byHandle.details.agentId, result.details.agentId);
  assert.equal(existsSync(marker), false, "reload did not rerun the gate command");
  assert.equal(JSON.stringify(persisted.data).includes("output"), false);
});

test("reload restores a failing runner gate receipt as an error without exposing stored logs", async () => {
  const fixture = createFixture();
  const marker = join(fixture.root, "reload-fail-ran.txt");
  const config = gateConfig(
    fixture,
    `node -e "require('fs').appendFileSync('${marker}','x'); process.stdout.write('secret-gate-stdout'); process.stderr.write('secret-gate-stderr'); process.exit(7)"`,
  );
  const first = {};
  const { result } = await dispatchForeground(fixture, first, config);
  assert.equal(result.details.gate.verdict, "failed");
  assert.equal(readFileSync(marker, "utf8"), "x");
  const persisted = first.appendEntries.find((entry) => entry.customType === RUNNER_GATE_ENTRY_TYPE);
  assert.ok(persisted);

  const reloadState = {
    branchEntries: [
      recordEntry({ id: result.details.agentId, status: "error", error: "runner gate failed: test failed" }),
      { type: "custom", customType: RUNNER_GATE_ENTRY_TYPE, data: persisted.data },
    ],
  };
  const reloadParent = makeParent(gateConfig(fixture), reloadState, {
    onResult({ params }) {
      const id = params.agent_id === "handle-one" ? result.details.agentId : params.agent_id;
      return savedResult(id, "error");
    },
  });

  const byId = await resultCall(reloadParent, result.details.agentId, fixture.linkedA);
  assert.equal(byId.details.gate.verdict, "failed");
  assert.equal(byId.isError, true);
  assert.equal(byId.details.status, "error");
  assert.match(byId.details.error, /runner gate failed/);
  assert.match(byId.content.map((entry) => entry.text).join("\n"), /Runner gate: failed/);

  const byHandle = await resultCall(reloadParent, "handle-one", fixture.linkedA);
  assert.equal(byHandle.details.gate.verdict, "failed");
  assert.equal(byHandle.isError, true);
  assert.equal(JSON.stringify(byHandle).includes("secret-gate-stderr"), false);
  assert.equal(JSON.stringify(byHandle).includes("secret-gate-stdout"), false);
  assert.equal(readFileSync(marker, "utf8"), "x", "reload did not rerun the gate command");
});

test("pending, malformed, missing, and duplicate runner receipts never pass after reload", async () => {
  const fixture = createFixture();
  const reload = async (branchEntries) => {
    const state = { branchEntries };
    const parent = makeParent(gateConfig(fixture), state, {
      onResult() { return savedResult("agent-1"); },
    });
    return { result: await resultCall(parent, "agent-1", fixture.linkedA), state };
  };
  const record = recordEntry();

  const pending = await reload([record, {
    type: "custom",
    customType: RUNNER_GATE_ENTRY_TYPE,
    data: passedReceipt({
      verdict: "unverified",
      completedAt: null,
      durationMs: 0,
      index: { baseline: "abc", final: null, unchanged: false, conclusion: "unverified" },
      results: [{
        name: "test", verdict: "not-run", exitCode: null, signal: null,
        killed: false, timedOut: false, interrupted: false, durationMs: 0,
      }],
    }),
  }]);
  assert.equal(pending.result.details.gate.verdict, "unverified");
  assert.notEqual(pending.result.isError, true);

  const malformed = await reload([record, {
    type: "custom",
    customType: RUNNER_GATE_ENTRY_TYPE,
    data: passedReceipt({ completedAt: null, output: "secret-raw-output" }),
  }]);
  assert.equal(malformed.result.details.gate.verdict, "unverified");
  assert.equal(JSON.stringify(malformed.result).includes("secret-raw-output"), false);

  const duplicate = await reload([
    record,
    { type: "custom", customType: RUNNER_GATE_ENTRY_TYPE, data: passedReceipt() },
    { type: "custom", customType: RUNNER_GATE_ENTRY_TYPE, data: passedReceipt({ results: [] }) },
  ]);
  assert.equal(duplicate.result.details.gate.verdict, "unverified", "latest malformed receipt wins over older valid one");

  const missing = await reload([record]);
  assert.equal(missing.result.details.gate.verdict, "unverified");
});

test("signal-terminated historical receipts never restore as passed", async () => {
  const fixture = createFixture();
  const state = {
    branchEntries: [
      recordEntry(),
      {
        type: "custom",
        customType: RUNNER_GATE_ENTRY_TYPE,
        data: passedReceipt({
          results: [{
            name: "test",
            verdict: "passed",
            exitCode: 0,
            signal: "SIGTERM",
            killed: false,
            timedOut: false,
            interrupted: false,
            durationMs: 1,
          }],
        }),
      },
    ],
  };
  const parent = makeParent(gateConfig(fixture), state, {
    onResult() { return savedResult("agent-1"); },
  });
  const result = await resultCall(parent, "agent-1", fixture.linkedA);
  assert.equal(result.details.gate.verdict, "unverified");
  assert.notEqual(result.isError, true);
});

test("cross-branch receipts do not leak into a branch without evidence", async () => {
  const fixture = createFixture();
  const state = { branchEntries: [] };
  const parent = makeParent(gateConfig(fixture), state, {
    onResult() { return savedResult("agent-1"); },
  });
  const result = await resultCall(parent, "agent-1", fixture.linkedA);
  assert.equal(result.details.gate, undefined);
  assert.equal(result.isError, undefined);
});

test("session shutdown persists interrupted runner evidence that reloads as unverified without rerun", async () => {
  const fixture = createFixture();
  const first = {};
  const parent = makeParent(gateConfig(fixture, 'node -e "setTimeout(()=>{}, 5000)"'), first);
  const started = await parent.facade.execute(`recovery-bg-${++callSeq}`, {
    op: "run",
    prompt: "Run the gate task",
    description: "run gate task",
    subagent_type: "runner",
    run_in_background: true,
  }, undefined, undefined, { cwd: fixture.linkedA });
  assert.equal(started.details.status, "background");
  parent.emit("session_shutdown");
  await waitFor(() => first.appendEntries.some((entry) => entry.customType === RUNNER_GATE_ENTRY_TYPE));
  const persisted = first.appendEntries.find((entry) => entry.customType === RUNNER_GATE_ENTRY_TYPE);
  assert.equal(persisted.data.results.some((entry) => entry.interrupted === true), true);
  assert.equal(JSON.stringify(persisted.data).includes("output"), false);

  const reloadState = {
    branchEntries: [
      recordEntry({ id: started.details.agentId, status: "error", background: true }),
      { type: "custom", customType: RUNNER_GATE_ENTRY_TYPE, data: persisted.data },
    ],
  };
  const reloadParent = makeParent(gateConfig(fixture), reloadState, {
    onResult() { return savedResult(started.details.agentId, "error"); },
  });
  const reloaded = await resultCall(reloadParent, started.details.agentId, fixture.linkedA);
  assert.equal(reloaded.details.gate.verdict, "unverified");
});

test("READMEs document branch-local gate recovery and package contents ship runtime files only", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const readmeZh = readFileSync(new URL("../README.zh-CN.md", import.meta.url), "utf8");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(readme, /Reload restores[^\n]*branch[^\n]*receipts/i);
  assert.match(readme, /pending, interrupted, malformed, or missing evidence stays unverified/i);
  assert.match(readmeZh, /重新加载[^\n]*分支/);
  assert.match(readmeZh, /未完成、被中断、格式错误或缺失的证据保持 unverified/);
  for (const required of ["index.ts", "agents", "README.md", "README.zh-CN.md", "LICENSE"]) {
    assert.ok(pkg.files.includes(required), `package files include ${required}`);
  }
  assert.equal(pkg.files.some((entry) => entry.includes("test")), false);
});
