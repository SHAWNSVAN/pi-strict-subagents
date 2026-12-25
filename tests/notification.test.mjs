import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const extensionModule = await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)));
const { createSubagentsFacade, AGENT_DISPATCH_MARKER } = extensionModule;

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
        return () => {};
      },
      off: noOp,
      removeListener: noOp,
      emit(channel, data) {
        for (const handler of [...(eventHandlers.get(channel) ?? [])]) handler(data);
      },
    },
  };
  return {
    pi,
    tools,
    sent,
    async emit(event, ...args) {
      let result;
      for (const handler of handlers.get(event) ?? []) result = await handler(...args);
      return result;
    },
  };
}

function makeFakeUpstream(calls = [], hooks = {}) {
  let seq = 0;
  return (pi) => {
    hooks.onPi?.(pi);
    pi.on("agent_before_settle", hooks.beforeSettle ?? (() => undefined));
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
        async execute(callId, params) {
          calls.push({ name, callId, params });
          if (name === "Agent") {
            const id = typeof params.resume === "string" ? params.resume : `agent-${++seq}`;
            return {
              content: [{ type: "text", text: `${params.run_in_background ? "background" : "foreground"} ${id}` }],
              details: { agentId: id, status: params.run_in_background ? "background" : "completed" },
            };
          }
          if (name === "get_subagent_result" && hooks.onResult) return hooks.onResult(params);
          return { content: [{ type: "text", text: "ok" }], details: { status: "completed" } };
        },
      });
    }
  };
}

function makeParent(config = {}, hooks = {}) {
  const env = makePi();
  const calls = [];
  createSubagentsFacade(makeFakeUpstream(calls, hooks), {
    maxActiveWorkers: 8,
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

function sessionNameFor(type, agentId) {
  return `${type}#${agentId.slice(0, 8)}`;
}

function childContext(sessionName) {
  return {
    cwd: "C:/work",
    sessionManager: { getSessionName: () => sessionName },
  };
}

async function spawnBackground(parent, overrides = {}) {
  return parent.facade.execute(`call-spawn-${Math.random()}`, {
    op: "run",
    prompt: "Inspect",
    description: "inspect",
    subagent_type: "worker",
    run_in_background: true,
    ...overrides,
  }, undefined, undefined, { cwd: "C:/work" });
}

async function resultCall(parent, agentId) {
  return parent.facade.execute(`call-result-${Math.random()}`, {
    op: "result",
    agent_id: agentId,
  }, undefined, undefined, { cwd: "C:/work" });
}

function completionMessage(id, status = "completed") {
  return {
    customType: "subagent-notification",
    content: `<task-notification><task-id>${id}</task-id>${status}</task-notification>`,
    display: true,
    details: { id, status, description: "inspect" },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("extension-generated contact wake and completion notices carry one marker without tagging child question or user input", async () => {
  let upstreamPi;
  const parent = makeParent({}, { onPi(pi) { upstreamPi = pi; } });
  const child = makeChild();
  const spawn = await spawnBackground(parent);
  const id = spawn.details.agentId;
  assert.equal(parent.calls[0].params.prompt, "Inspect");
  assert.equal(parent.calls[0].params.prompt.includes(AGENT_DISPATCH_MARKER), false);

  const waiting = child.tool.execute(
    "child-ask",
    { question: "Which option?", context: "A or B" },
    undefined, undefined,
    childContext(sessionNameFor("worker", id)),
  );
  await tick();
  assert.equal(parent.sent.length, 1);
  const wake = parent.sent[0].message;
  assert.equal(wake.customType, "subagent-contact");
  assert.equal(wake.content.startsWith(`${AGENT_DISPATCH_MARKER}\n`), true);
  assert.equal(wake.content.split(AGENT_DISPATCH_MARKER).length - 1, 1);
  assert.match(wake.content, /问题：Which option\?/);
  assert.equal(wake.details.question, "Which option?");
  assert.equal(wake.details.question.includes(AGENT_DISPATCH_MARKER), false);

  const reply = await parent.facade.execute("reply-1", {
    op: "reply", agent_id: id, message: "Use option B",
  }, undefined, undefined, { cwd: "C:/work" });
  assert.equal(reply.content[0].text.includes(AGENT_DISPATCH_MARKER), false);
  const outcome = await waiting;
  assert.equal(outcome.content[0].text.includes(AGENT_DISPATCH_MARKER), false);
  assert.match(outcome.content[0].text, /Use option B/);
  assert.equal(parent.sent.length, 1, "reply does not synthesize another message");

  upstreamPi.sendMessage(completionMessage(id), { deliverAs: "steer", triggerTurn: true });
  assert.equal(parent.sent.length, 2);
  const notice = parent.sent[1].message;
  assert.equal(notice.customType, "subagent-notification");
  assert.equal(notice.content.startsWith(`${AGENT_DISPATCH_MARKER}\n`), true);
  assert.equal(notice.content.split(AGENT_DISPATCH_MARKER).length - 1, 1);
  assert.match(notice.content, /<task-notification>/);
  assert.equal(notice.details.id, id);
  assert.equal(notice.details.question, undefined);
});

test("terminal result delivery suppresses its completion notice while undelivered, running, alias, and resumed runs still notify", async () => {
  let upstreamPi;
  let resultResponse = (params) => ({
    content: [{ type: "text", text: `result ${params.agent_id}` }],
    details: { status: "completed", agentId: params.agent_id },
  });
  const parent = makeParent({}, {
    onPi(pi) { upstreamPi = pi; },
    onResult(params) { return resultResponse(params); },
  });

  const delivered = await spawnBackground(parent);
  const deliveredId = delivered.details.agentId;
  const terminal = await resultCall(parent, deliveredId);
  assert.equal(terminal.content[0].text.includes(AGENT_DISPATCH_MARKER), false);
  upstreamPi.sendMessage(completionMessage(deliveredId), { deliverAs: "steer", triggerTurn: true });
  assert.equal(parent.sent.length, 0, "already delivered terminal result skips completion notice");

  const running = await spawnBackground(parent);
  const runningId = running.details.agentId;
  resultResponse = (params) => ({
    content: [{ type: "text", text: "still running" }],
    details: { status: "running", agentId: params.agent_id },
  });
  await resultCall(parent, runningId);
  upstreamPi.sendMessage(completionMessage(runningId), { deliverAs: "steer", triggerTurn: true });
  assert.equal(parent.sent.length, 1, "non-terminal result does not consume the completion notice");
  assert.equal(parent.sent[0].message.content.startsWith(`${AGENT_DISPATCH_MARKER}\n`), true);

  const aliased = await spawnBackground(parent);
  const aliasedId = aliased.details.agentId;
  resultResponse = (params) => ({
    content: [{ type: "text", text: "done by alias" }],
    details: { status: "completed", agentId: aliasedId },
  });
  await resultCall(parent, "alias-three");
  upstreamPi.sendMessage(completionMessage(aliasedId), { deliverAs: "steer", triggerTurn: true });
  assert.equal(parent.sent.length, 1, "terminal result resolved through an alias suppresses the resolved id");

  const resumed = await spawnBackground(parent);
  const resumedId = resumed.details.agentId;
  resultResponse = (params) => ({
    content: [{ type: "text", text: "first run" }],
    details: { status: "completed", agentId: params.agent_id },
  });
  await resultCall(parent, resumedId);
  upstreamPi.sendMessage(completionMessage(resumedId), { deliverAs: "steer", triggerTurn: true });
  assert.equal(parent.sent.length, 1);

  await spawnBackground(parent, { input: JSON.stringify({ resume: resumedId }) });
  upstreamPi.sendMessage(completionMessage(resumedId), { deliverAs: "steer", triggerTurn: true });
  assert.equal(parent.sent.length, 2, "a resumed run's new completion notice is delivered once");
  assert.equal(parent.sent[1].message.content.startsWith(`${AGENT_DISPATCH_MARKER}\n`), true);
  assert.equal(parent.sent[1].message.content.split(AGENT_DISPATCH_MARKER).length - 1, 1);
});

test("headless before-settle notifications share marker and consumed-result filtering", async () => {
  let upstreamPi;
  const parent = makeParent({}, {
    onPi(pi) { upstreamPi = pi; },
    beforeSettle(event) { return { entries: event.entries, continue: true }; },
  });
  const consumed = await spawnBackground(parent);
  const consumedId = consumed.details.agentId;
  await resultCall(parent, consumedId);

  const entry = (id) => ({
    type: "custom_message",
    customType: "subagent-notification",
    content: `<task-notification><task-id>${id}</task-id>done</task-notification>`,
    display: true,
    details: { id, status: "completed", description: "inspect" },
  });
  const result = await parent.emit("agent_before_settle", {
    entries: [entry(consumedId), entry("agent-other")],
    outcome: "completed",
  }, { mode: "print" });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].details.id, "agent-other");
  assert.equal(result.entries[0].content.startsWith(`${AGENT_DISPATCH_MARKER}\n`), true);
  assert.equal(result.entries[0].content.split(AGENT_DISPATCH_MARKER).length - 1, 1);
  assert.equal(upstreamPi !== undefined, true);
});
