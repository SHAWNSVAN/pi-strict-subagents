import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const extensionModule = await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)));
const {
  createSubagentsFacade,
  resolveContactTimeoutMinutes,
  DEFAULT_CONTACT_TIMEOUT_MINUTES,
  CONTACT_FOREGROUND_GUIDANCE,
} = extensionModule;
const tempRoots = [];
process.on("exit", () => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function makePi() {
  const tools = [];
  const handlers = new Map();
  const eventHandlers = new Map();
  const sent = [];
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
    sendMessage(message, options) { sent.push({ message, options }); },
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
    sent,
    listenerCount(channel) {
      return eventHandlers.get(channel)?.length ?? 0;
    },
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
          if (name === "Agent" && !params.run_in_background && hooks.onForeground) {
            return hooks.onForeground({ callId, params, signal, onUpdate, ctx });
          }
          if (name === "Agent") {
            const id = `agent-${++seq}`;
            return {
              content: [{ type: "text", text: `background ${id}` }],
              details: { agentId: id, status: "background" },
            };
          }
          return { content: [{ type: "text", text: "ok" }], details: { status: "completed" } };
        },
      });
    }
  };
}

function createLinkedWorktree() {
  const root = mkdtempSync(join(tmpdir(), "subagents-lean-contact-wt-"));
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
  createSubagentsFacade(makeFakeUpstream(calls, hooks), {
    maxActiveWorkers: 2,
    maxActiveReviewers: 1,
    ...config,
  })(env.pi);
  return { ...env, facade: env.tools[0], calls };
}

function makeChild() {
  const env = makePi();
  createSubagentsFacade(() => {}, {})(env.pi);
  const tool = env.tools.find((entry) => entry.name === "contact_supervisor");
  return { ...env, tool };
}

function childContext(sessionName) {
  return {
    cwd: "C:/work",
    sessionManager: { getSessionName: () => sessionName },
  };
}

function sessionNameFor(type, agentId) {
  return `${type}#${agentId.slice(0, 8)}`;
}

async function spawnBackground(parent, type = "worker", cwd = "C:/work") {
  const result = await parent.facade.execute(`call-spawn-${type}-${Math.random()}`, {
    op: "run",
    prompt: "Inspect",
    description: "inspect",
    subagent_type: type,
    run_in_background: true,
  }, undefined, undefined, { cwd });
  return result.details.agentId;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("contact_supervisor is child-only and help exposes reply and contact usage", async () => {
  const parent = makeParent();
  assert.deepEqual(parent.tools.map((tool) => tool.name), ["subagent"]);
  assert.deepEqual(parent.facade.parameters.properties.op.enum, ["run", "result", "steer", "reply", "help"]);

  const child = makeChild();
  assert.deepEqual(child.tools.map((tool) => tool.name), ["contact_supervisor"]);
  assert.deepEqual(child.tool.parameters.required, ["question"]);
  assert.ok(child.tool.parameters.properties.context);

  const replyHelp = await parent.facade.execute("help-reply", { op: "help", input: "reply" }, undefined, undefined, { cwd: "C:/work" });
  assert.match(replyHelp.content[0].text, /reply -> subagent/);
  assert.match(replyHelp.content[0].text, /agent_id/);
  assert.match(replyHelp.content[0].text, /message/);

  const contactHelp = await parent.facade.execute("help-contact", { op: "help", input: "contact_supervisor" }, undefined, undefined, { cwd: "C:/work" });
  assert.match(contactHelp.content[0].text, /contact_supervisor -> child tool/);
  assert.match(contactHelp.content[0].text, /question/);
  assert.match(contactHelp.content[0].text, /context/);

  const summary = await parent.facade.execute("help-summary", { op: "help" }, undefined, undefined, { cwd: "C:/work" });
  assert.match(summary.content[0].text, /reply/);
  assert.match(summary.content[0].text, /contact_supervisor/);
});

test("foreground worker/runner receives exact guidance immediately with no pending wait", async () => {
  const linked = createLinkedWorktree();
  let child;
  let foregroundResult;
  const parent = makeParent({}, {
    onForeground: async () => {
      foregroundResult = await child.tool.execute(
        "child-foreground",
        { question: "Should I continue?" },
        undefined,
        undefined,
        childContext("worker#agent-fg"),
      );
      return { content: [{ type: "text", text: "done" }], details: { status: "completed" } };
    },
  });
  child = makeChild();

  const startedAt = Date.now();
  await spawnForeground(parent, "worker", "C:/work");
  assert.match(foregroundResult.content[0].text, new RegExp(CONTACT_FOREGROUND_GUIDANCE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(foregroundResult.details.status, "error");
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(parent.sent.length, 0);
  await spawnForeground(parent, "runner", linked);
  const stale = await parent.facade.execute("reply-foreground", {
    op: "reply", agent_id: "agent-fg", message: "late",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.match(stale.content[0].text, /unknown agent|no pending question/i);

  async function spawnForeground(env, type, cwd) {
    return env.facade.execute(`call-fg-${type}`, {
      op: "run",
      prompt: "Inspect",
      description: "inspect",
      subagent_type: type,
    }, undefined, undefined, { cwd });
  }
});

test("background question wakes idle parent with followUp and reply unblocks child", async () => {
  const parent = makeParent({ maxActiveWorkers: 2 });
  const child = makeChild();
  const firstId = await spawnBackground(parent, "worker");
  const firstChild = child.tool.execute(
    "child-ask-1",
    { question: "Which option?", context: "A or B" },
    undefined,
    undefined,
    childContext(sessionNameFor("worker", firstId)),
  );
  await tick();

  assert.equal(parent.sent.length, 1);
  const wake = parent.sent[0];
  assert.equal(wake.message.customType, "subagent-contact");
  assert.equal(wake.message.details.agentId, firstId);
  assert.equal(wake.message.details.question, "Which option?");
  assert.equal(wake.message.details.context, "A or B");
  assert.match(wake.message.content, new RegExp(firstId));
  assert.match(wake.message.content, /Which option\?/);
  assert.match(wake.message.content, /op:\s*"reply"/);
  assert.deepEqual(wake.options, { deliverAs: "followUp", triggerTurn: true });
  assert.equal(await Promise.race([firstChild.then(() => true), tick().then(() => false)]), false);

  await assert.rejects(
    parent.facade.execute("reply-missing-message", { op: "reply", agent_id: firstId }, undefined, undefined, { cwd: "C:/work" }),
    /requires message/,
  );
  await assert.rejects(
    parent.facade.execute("reply-missing-agent", { op: "reply", message: "x" }, undefined, undefined, { cwd: "C:/work" }),
    /requires agent_id/,
  );

  const secondId = await spawnBackground(parent, "worker");
  const secondChild = child.tool.execute(
    "child-ask-2",
    { question: "Second question?" },
    undefined,
    undefined,
    childContext(sessionNameFor("worker", secondId)),
  );
  await tick();
  assert.equal(parent.sent.length, 2);

  const firstReply = await parent.facade.execute("reply-1", {
    op: "reply", agent_id: firstId, message: "Use option B",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.match(firstReply.content[0].text, /Reply delivered/);
  assert.equal(firstReply.details.status, "replied");

  const firstOutcome = await firstChild;
  assert.equal(firstOutcome.details.status, "replied");
  assert.match(firstOutcome.content[0].text, /Use option B/);

  const staleReply = await parent.facade.execute("reply-stale", {
    op: "reply", agent_id: firstId, message: "Again",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.match(staleReply.content[0].text, /already settled/);
  assert.equal(await Promise.race([secondChild.then(() => true), tick().then(() => false)]), false);

  const unknownReply = await parent.facade.execute("reply-unknown", {
    op: "reply", agent_id: "does-not-exist", message: "Hello",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.match(unknownReply.content[0].text, /unknown agent/);

  parent.emit("message_start", {
    message: { role: "custom", content: `<task-notification><task-id>${firstId}</task-id></task-notification>` },
  });
  const thirdId = await spawnBackground(parent, "worker");
  const activeNoPending = await parent.facade.execute("reply-no-pending", {
    op: "reply", agent_id: thirdId, message: "Nothing asked",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.equal(activeNoPending.details.status, "error");
  assert.equal(activeNoPending.details.error, "no_pending_question");
  assert.match(activeNoPending.content[0].text, /no pending question/);

  const secondReply = await parent.facade.execute("reply-2", {
    op: "reply", agent_id: secondId, message: "Second answer",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.equal(secondReply.details.status, "replied");
  const secondOutcome = await secondChild;
  assert.equal(secondOutcome.details.status, "replied");
  assert.match(secondOutcome.content[0].text, /Second answer/);
});

test("real host sessionManager resolves worker/runner <type>#<id8> and rejects missing manager or raw IDs", async () => {
  const linked = createLinkedWorktree();
  const parent = makeParent({ maxActiveWorkers: 4 });
  const child = makeChild();

  for (const type of ["worker", "runner"]) {
    const cwd = type === "runner" ? linked : "C:/work";
    const id = await spawnBackground(parent, type, cwd);
    const manager = SessionManager.inMemory(cwd);
    assert.equal(manager.getSessionName(), undefined);
    const sessionName = sessionNameFor(type, id);
    manager.appendSessionInfo(sessionName);
    assert.equal(manager.getSessionName(), sessionName);

    const wait = child.tool.execute(
      `real-manager-${type}`,
      { question: `Question from ${type}` },
      undefined,
      undefined,
      { cwd, sessionManager: manager },
    );
    await tick();
    assert.equal(parent.sent.length, type === "worker" ? 1 : 2);
    const wake = parent.sent.at(-1);
    assert.equal(wake.message.details.agentId, id);
    const reply = await parent.facade.execute(`real-reply-${type}`, {
      op: "reply", agent_id: id, message: `Answer for ${type}`,
    }, undefined, undefined, { cwd });
    assert.equal(reply.details.status, "replied");
    const outcome = await wait;
    assert.equal(outcome.details.status, "replied");
    assert.match(outcome.content[0].text, new RegExp(`Answer for ${type}`));
  }

  const activeId = await spawnBackground(parent, "worker");
  const sentBeforeRejections = parent.sent.length;
  const expectRejectedContact = async (callId, ctx) => {
    const controller = new AbortController();
    const pending = child.tool.execute(callId, { question: callId }, controller.signal, undefined, ctx);
    const result = await Promise.race([pending, tick().then(() => null)]);
    if (!result) {
      controller.abort();
      await pending;
    }
    assert.ok(result, `${callId} must reject immediately`);
    assert.equal(result.details.status, "error");
    assert.equal(result.content[0].text, CONTACT_FOREGROUND_GUIDANCE);
  };

  const rawManager = SessionManager.inMemory("C:/work");
  rawManager.appendSessionInfo(activeId);
  await expectRejectedContact("raw-id-contact", { cwd: "C:/work", sessionManager: rawManager });
  await expectRejectedContact("missing-manager-contact", {
    cwd: "C:/work",
    sessionName: sessionNameFor("worker", activeId),
  });
  await expectRejectedContact("missing-method-contact", { cwd: "C:/work", sessionManager: {} });
  assert.equal(parent.sent.length, sentBeforeRejections);

  const noPending = await parent.facade.execute("reply-after-rejected-contact", {
    op: "reply", agent_id: activeId, message: "Nothing pending",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.equal(noPending.details.error, "no_pending_question");
});

test("background runner can contact the parent and timeout configuration validates", async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    assert.equal(DEFAULT_CONTACT_TIMEOUT_MINUTES, 20);
    assert.equal(resolveContactTimeoutMinutes({}), 20);
    assert.equal(resolveContactTimeoutMinutes({ contactTimeoutMinutes: 2.5 }), 2.5);
    for (const invalid of [0, -3, Number.NaN, "20"]) {
      assert.equal(resolveContactTimeoutMinutes({ contactTimeoutMinutes: invalid }), 20);
    }
    assert.ok(warnings.length >= 4);
  } finally {
    console.warn = originalWarn;
  }

  const linked = createLinkedWorktree();
  const parent = makeParent({ maxActiveWorkers: 1, contactTimeoutMinutes: 0.01 });
  const child = makeChild();
  const id = await spawnBackground(parent, "runner", linked);
  const wait = child.tool.execute(
    "runner-contact",
    { question: "Run the slow suite?" },
    undefined,
    undefined,
    childContext(sessionNameFor("runner", id)),
  );
  await tick();
  assert.equal(parent.sent.length, 1);
  await parent.facade.execute("runner-reply", {
    op: "reply", agent_id: id, message: "Yes, run it",
  }, undefined, undefined, { cwd: linked });
  const outcome = await wait;
  assert.equal(outcome.details.status, "replied");
  assert.match(outcome.content[0].text, /Yes, run it/);
});

test("configured timeout returns blocked and releases the worker slot", async () => {
  const parent = makeParent({ maxActiveWorkers: 1, contactTimeoutMinutes: 0.001 });
  const child = makeChild();
  const id = await spawnBackground(parent, "worker");
  const wait = child.tool.execute(
    "timeout-contact",
    { question: "No answer?" },
    undefined,
    undefined,
    childContext(sessionNameFor("worker", id)),
  );
  await tick();
  assert.equal(parent.sent.length, 1);

  await assert.rejects(spawnBackground(parent, "worker"), /concurrency limit/);
  const outcome = await wait;
  assert.equal(outcome.details.status, "blocked");
  assert.equal(outcome.details.reason, "timeout");
  assert.match(outcome.content[0].text, /blocked/i);

  const nextId = await spawnBackground(parent, "worker");
  assert.ok(nextId);
  const lateReply = await parent.facade.execute("reply-timeout", {
    op: "reply", agent_id: id, message: "Too late",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.match(lateReply.content[0].text, /already settled.*timeout/i);
});

test("child abort, parent shutdown, stop event, and child shutdown clear pending and slots", async () => {
  const parent = makeParent({ maxActiveWorkers: 1 });
  const child = makeChild();

  const id1 = await spawnBackground(parent, "worker");
  const controller = new AbortController();
  const wait1 = child.tool.execute(
    "abort-contact",
    { question: "abort me" },
    controller.signal,
    undefined,
    childContext(sessionNameFor("worker", id1)),
  );
  await tick();
  controller.abort();
  const outcome1 = await wait1;
  assert.equal(outcome1.details.status, "blocked");
  assert.equal(outcome1.details.reason, "aborted");
  const id2 = await spawnBackground(parent, "worker");
  assert.ok(id2);

  const wait2 = child.tool.execute(
    "shutdown-contact",
    { question: "shutdown me" },
    undefined,
    undefined,
    childContext(sessionNameFor("worker", id2)),
  );
  await tick();
  parent.emit("session_shutdown", { reason: "quit" });
  const outcome2 = await wait2;
  assert.equal(outcome2.details.status, "blocked");
  assert.equal(outcome2.details.reason, "shutdown");
  assert.ok(await spawnBackground(parent, "worker"));

  const stopParent = makeParent({ maxActiveWorkers: 1 });
  const id3 = await spawnBackground(stopParent, "worker");
  assert.ok(id3);

  const wait3 = child.tool.execute(
    "stop-contact",
    { question: "stop me" },
    undefined,
    undefined,
    childContext(sessionNameFor("worker", id3)),
  );
  await tick();
  stopParent.pi.events.emit("subagents:failed", { id: id3, status: "stopped" });
  const outcome3 = await wait3;
  assert.equal(outcome3.details.status, "blocked");
  assert.equal(outcome3.details.reason, "stopped");
  const id4 = await spawnBackground(stopParent, "worker");
  assert.ok(id4);

  const child2 = makeChild();
  const wait4 = child2.tool.execute(
    "child-shutdown-contact",
    { question: "child shutdown" },
    undefined,
    undefined,
    childContext(sessionNameFor("worker", id4)),
  );
  await tick();
  child2.emit("session_shutdown", { reason: "quit" });
  const outcome4 = await wait4;
  assert.equal(outcome4.details.status, "blocked");
  assert.equal(outcome4.details.reason, "aborted");
  assert.ok(await spawnBackground(stopParent, "worker"));
});

test("session_shutdown clears known/settled agents and removes event listeners", async () => {
  const parent = makeParent({ maxActiveWorkers: 1 });
  const child = makeChild();
  const id = await spawnBackground(parent, "worker");
  const wait = child.tool.execute(
    "settled-contact",
    { question: "settle before shutdown" },
    undefined,
    undefined,
    childContext(sessionNameFor("worker", id)),
  );
  await tick();
  const reply = await parent.facade.execute("reply-before-shutdown", {
    op: "reply", agent_id: id, message: "answer",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.equal(reply.details.status, "replied");
  assert.equal((await wait).details.status, "replied");
  const beforeShutdown = await parent.facade.execute("reply-settled-before", {
    op: "reply", agent_id: id, message: "again",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.equal(beforeShutdown.details.error, "already_settled");
  assert.equal(parent.listenerCount("subagents:completed"), 1);
  assert.equal(parent.listenerCount("subagents:failed"), 1);

  parent.emit("session_shutdown", { reason: "quit" });
  assert.equal(parent.listenerCount("subagents:completed"), 0);
  assert.equal(parent.listenerCount("subagents:failed"), 0);
  const afterShutdown = await parent.facade.execute("reply-after-shutdown", {
    op: "reply", agent_id: id, message: "late",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.equal(afterShutdown.details.error, "unknown_agent");
  assert.match(afterShutdown.content[0].text, /unknown agent/);
});

test("malformed config warns and falls back to default timeout without crashing", () => {
  const root = mkdtempSync(join(tmpdir(), "subagents-lean-contact-config-"));
  tempRoots.push(root);
  const previousHome = process.env.HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    process.env.HOME = root;
    delete process.env.PI_CODING_AGENT_DIR;
    mkdirSync(join(root, ".pi", "agent"), { recursive: true });
    const configPath = join(root, ".pi", "agent", "pi-subagents-lean.json");
    writeFileSync(configPath, "{ not json");
    const env1 = makePi();
    createSubagentsFacade(makeFakeUpstream())(env1.pi);
    assert.ok(warnings.some((line) => /malformed config/.test(line)));

    writeFileSync(configPath, JSON.stringify({ contactTimeoutMinutes: -5 }));
    const env2 = makePi();
    createSubagentsFacade(makeFakeUpstream())(env2.pi);
    assert.ok(warnings.some((line) => /invalid contactTimeoutMinutes/.test(line)));
  } finally {
    console.warn = originalWarn;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("only worker and runner agent configs expose contact_supervisor", async () => {
  const { loadCustomAgents } = await jiti.import("@tintinweb/pi-subagents/src/custom-agents.ts");
  const root = mkdtempSync(join(tmpdir(), "subagents-lean-contact-agents-"));
  tempRoots.push(root);
  const project = join(root, "project");
  const globalDir = join(root, "global");
  mkdirSync(project);
  mkdirSync(join(globalDir, "agents"), { recursive: true });
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const agentsDir = fileURLToPath(new URL("../agents", import.meta.url));
  try {
    process.env.PI_CODING_AGENT_DIR = globalDir;
    const agents = loadCustomAgents(project, false, { packageDirs: [agentsDir], packageFiles: [] });
    const worker = agents.get("worker");
    const runner = agents.get("runner");
    const reviewer = agents.get("reviewer");
    const researcher = agents.get("researcher");
    assert.ok(worker && runner && reviewer && researcher);

    assert.equal(worker.extensions, true);
    assert.equal(worker.extSelectors, undefined);
    assert.equal(runner.extSelectors, undefined);
    assert.deepEqual(runner.extensions, ["pi-subagents-lean"]);

    assert.equal(reviewer.extensions, false);
    assert.deepEqual(reviewer.builtinToolNames, ["read", "grep", "find", "ls"]);

    assert.equal(researcher.extensions, true);
    assert.ok(researcher.extSelectors.length > 0);
    assert.ok(researcher.extSelectors.every((entry) => entry.startsWith("ext:pi-web-access")));
    assert.equal(researcher.extSelectors.some((entry) => entry.includes("contact_supervisor") || entry.includes("pi-subagents-lean")), false);
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(root, { recursive: true, force: true });
  }
});
