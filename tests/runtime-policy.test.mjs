import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const extensionModule = await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)));
const {
  createSubagentsFacade,
  resolveMaxSubagentSpawnsPerRun,
  DEFAULT_MAX_SUBAGENT_SPAWNS_PER_RUN,
} = extensionModule;
const tempRoots = [];
process.on("exit", () => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function makePi() {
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
          calls.push({ name, callId, params });
          if (name === "Agent" && hooks.onAgent) {
            return hooks.onAgent({ callId, params, signal, onUpdate, ctx, nextId: () => `agent-${++seq}` });
          }
          if (name === "Agent") {
            if (params.run_in_background) {
              const id = `agent-${++seq}`;
              return {
                content: [{ type: "text", text: `background ${id}` }],
                details: { agentId: id, status: "background" },
              };
            }
            return {
              content: [{ type: "text", text: "ok" }],
              details: { status: "completed", agentId: `agent-${++seq}` },
            };
          }
          return { content: [{ type: "text", text: "ok" }], details: { status: "completed" } };
        },
      });
    }
  };
}

function createLinkedWorktree() {
  const root = mkdtempSync(join(tmpdir(), "subagents-lean-policy-wt-"));
  tempRoots.push(root);
  const main = join(root, "main");
  const linked = join(root, "linked");
  mkdirSync(main);
  execFileSync("git", ["init", "-q"], { cwd: main });
  writeFileSync(join(main, "README.md"), "fixture\n");
  execFileSync("git", ["add", "."], { cwd: main });
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"], { cwd: main });
  execFileSync("git", ["worktree", "add", "-q", "--detach", linked], { cwd: main });
  return linked;
}

function makeParent(config = {}, hooks = {}) {
  const env = makePi();
  const calls = [];
  createSubagentsFacade(makeFakeUpstream(calls, hooks), config)(env.pi);
  return { ...env, facade: env.tools[0], calls };
}

let callSeq = 0;
function dispatch(parent, overrides = {}, cwd = process.cwd()) {
  const input = overrides.input;
  const base = {
    op: "run",
    prompt: "Inspect the task",
    description: "inspect task",
    subagent_type: "worker",
  };
  const params = { ...base, ...overrides };
  if (input === undefined) delete params.input;
  return parent.facade.execute(
    `call-policy-${++callSeq}`,
    params,
    undefined,
    undefined,
    { cwd },
  );
}

test("user before_agent_start resets the spawn budget; agent_start, custom wake, completion, help do not", async () => {
  const parent = makeParent({ maxSubagentSpawnsPerRun: 1 });
  await dispatch(parent);

  await assert.rejects(() => dispatch(parent), /spawn budget exhausted/);
  parent.emit("agent_start", {});
  await assert.rejects(() => dispatch(parent), /spawn budget exhausted/);
  parent.emit("before_agent_start", {
    messageType: "custom",
    message: { role: "custom", content: "wake from completion" },
  });
  await assert.rejects(() => dispatch(parent), /spawn budget exhausted/);
  parent.emit("message_start", {
    message: { role: "custom", content: "<task-id>agent-1</task-id>" },
  });
  await parent.facade.execute("call-policy-help", { op: "help", input: "run" }, undefined, undefined, { cwd: process.cwd() });
  await assert.rejects(() => dispatch(parent), /spawn budget exhausted/);

  parent.emit("before_agent_start", { messageType: "user", prompt: "new user request" });
  const result = await dispatch(parent);
  assert.equal(result.details.status, "completed");
  await assert.rejects(() => dispatch(parent), /spawn budget exhausted/);
});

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

test("budget rejects N+1 with count, cap, and config path and never refunds completions", async () => {
  const parent = makeParent({ maxSubagentSpawnsPerRun: 2 });
  await dispatch(parent);
  await dispatch(parent, { run_in_background: true });
  const firstId = parent.calls[1].callId;
  assert.ok(firstId);

  const err = await rejection(dispatch(parent));
  assert.match(err.message, /spawn budget exhausted/);
  assert.match(err.message, /2\/2/);
  assert.match(err.message, /maxSubagentSpawnsPerRun/);
  assert.match(err.message, /pi-subagents-lean\.json/);

  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  parent.emit("before_agent_start", {
    messageType: "custom",
    message: { role: "custom", content: "completion notice" },
  });
  await assert.rejects(() => dispatch(parent), /spawn budget exhausted/);
});

test("default budget allows 64 dispatches and rejects the 65th", async () => {
  const parent = makeParent({ maxActiveWorkers: 4 });
  for (let index = 0; index < 64; index += 1) {
    await dispatch(parent);
  }
  await assert.rejects(() => dispatch(parent), /64\/64/);
});

test("failed dispatch consumes budget and is not refunded", async () => {
  const parent = makeParent(
    { maxSubagentSpawnsPerRun: 1 },
    {
      onAgent() {
        throw new Error("upstream failed");
      },
    },
  );
  await assert.rejects(() => dispatch(parent), /upstream failed/);
  await assert.rejects(() => dispatch(parent), /spawn budget exhausted/);
});

test("validation and concurrency rejections consume nothing; budget-full rejections consume nothing", async () => {
  const parent = makeParent({ maxSubagentSpawnsPerRun: 2, maxActiveWorkers: 1 });

  await assert.rejects(() => dispatch(parent, { subagent_type: "unknown" }), /subagent_type must be one of/);
  await assert.rejects(() => dispatch(parent, { prompt: "x".repeat(281) }), /prompt is too long/);
  await assert.rejects(() => dispatch(parent, { subagent_type: "runner" }, tmpdir()), /runner/);
  await assert.rejects(() => dispatch(parent, { prompt: undefined }), /parameters are invalid/);

  const first = await dispatch(parent, { run_in_background: true });
  assert.equal(first.details.agentId, "agent-1");
  await assert.rejects(() => dispatch(parent, { run_in_background: true }), /concurrency limit/);

  parent.pi.events.emit("subagents:completed", { id: "agent-1", status: "completed" });
  await dispatch(parent);
  const err = await rejection(dispatch(parent));
  assert.match(err.message, /spawn budget exhausted/);
  assert.match(err.message, /2\/2/);
  await assert.rejects(() => dispatch(parent), /2\/2/);
});

test("parallel calls cannot race past the budget cap", async () => {
  const parent = makeParent(
    { maxSubagentSpawnsPerRun: 2, maxActiveWorkers: 4 },
    {
      async onAgent({ nextId }) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          content: [{ type: "text", text: "ok" }],
          details: { status: "completed", agentId: nextId() },
        };
      },
    },
  );
  const settled = await Promise.allSettled([
    dispatch(parent),
    dispatch(parent),
    dispatch(parent),
  ]);
  assert.equal(settled.filter((entry) => entry.status === "fulfilled").length, 2);
  const rejected = settled.filter((entry) => entry.status === "rejected");
  assert.equal(rejected.length, 1);
  assert.match(String(rejected[0].reason), /spawn budget exhausted/);
  assert.equal(parent.calls.length, 2);
});

test("all four roles and worker resumes consume the spawn budget", async () => {
  const linked = createLinkedWorktree();
  const parent = makeParent({ maxSubagentSpawnsPerRun: 5, maxActiveWorkers: 4 });
  await dispatch(parent, { subagent_type: "worker" });
  await dispatch(parent, { subagent_type: "reviewer" });
  await dispatch(parent, { subagent_type: "researcher" });
  await dispatch(parent, { subagent_type: "runner" }, linked);
  await dispatch(parent, { subagent_type: "worker", input: JSON.stringify({ resume: "agent-1" }) });
  await assert.rejects(() => dispatch(parent, { subagent_type: "worker" }), /5\/5/);
});

test("session_shutdown clears the spawn budget", async () => {
  const parent = makeParent({ maxSubagentSpawnsPerRun: 1 });
  await dispatch(parent);
  await assert.rejects(() => dispatch(parent), /spawn budget exhausted/);
  parent.emit("session_shutdown");
  const result = await dispatch(parent);
  assert.equal(result.details.status, "completed");
});

test("invalid maxSubagentSpawnsPerRun warns and falls back to 64", () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    assert.equal(DEFAULT_MAX_SUBAGENT_SPAWNS_PER_RUN, 64);
    assert.equal(resolveMaxSubagentSpawnsPerRun({}), 64);
    assert.equal(resolveMaxSubagentSpawnsPerRun({ maxSubagentSpawnsPerRun: 3 }), 3);
    for (const invalid of [0, -1, 1.5, "2", null, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(resolveMaxSubagentSpawnsPerRun({ maxSubagentSpawnsPerRun: invalid }), 64);
    }
    assert.ok(warnings.length >= 6);
    assert.ok(warnings.some((line) => /invalid maxSubagentSpawnsPerRun/.test(line)));
    warnings.length = 0;
    makeParent({ maxSubagentSpawnsPerRun: 0 });
    assert.ok(warnings.some((line) => /invalid maxSubagentSpawnsPerRun/.test(line)));
  } finally {
    console.warn = originalWarn;
  }
});

test("both READMEs pin engine 0.27.0 and document maxSubagentSpawnsPerRun", () => {
  for (const file of ["README.md", "README.zh-CN.md"]) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(text, /0\.27\.0/);
    assert.doesNotMatch(text, /0\.26\.3/);
    assert.match(text, /maxSubagentSpawnsPerRun/);
    assert.match(text, /\| `maxSubagentSpawnsPerRun` \| `64` \|/);
  }
});
