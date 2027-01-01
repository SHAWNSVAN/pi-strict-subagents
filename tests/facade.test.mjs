import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const extensionModule = await jiti.import(fileURLToPath(new URL("../index.ts", import.meta.url)));
const { createSubagentsFacade, DEFAULT_RESEARCHER_TOOLS } = extensionModule;
const tempRoots = [];
process.on("exit", () => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function makeFakeUpstream(calls = []) {
  return (pi) => {
    for (const name of ["Agent", "get_subagent_result", "steer_subagent", "SubagentWorkflow"]) {
      const marker = Type.Optional(Type.String({ description: `${name} marker` }));
      const parameters = name === "Agent"
        ? Type.Object({
            marker,
            prompt: Type.String(),
            description: Type.String(),
            subagent_type: Type.String(),
            model: Type.Optional(Type.String({ description: "Upstream model override description." })),
            thinking: Type.Optional(Type.String({ description: "Upstream thinking level description." })),
          })
        : name === "get_subagent_result"
          ? Type.Object({
              marker,
              agent_id: Type.String(),
              wait: Type.Optional(Type.Boolean()),
              verbose: Type.Optional(Type.Boolean()),
            })
          : name === "SubagentWorkflow"
            ? Type.Object({
                marker,
                script: Type.Optional(Type.String()),
                scriptPath: Type.Optional(Type.String()),
                name: Type.Optional(Type.String()),
                args: Type.Optional(Type.Any()),
                resumeFromRunId: Type.Optional(Type.String()),
                title: Type.Optional(Type.String()),
                description: Type.Optional(Type.String()),
              })
            : Type.Object({
                marker,
                agent_id: Type.String(),
                message: Type.String(),
              });
      pi.registerTool({
        name,
        description: `${name} full description`,
        parameters,
        renderCall(args, theme, context) {
          return { kind: "call", name, args, theme, context };
        },
        renderResult(result, options, theme, context) {
          return { kind: "result", name, result, options, theme, context };
        },
        async execute(callId, params, signal, onUpdate, ctx) {
          calls.push({ name, callId, params, signal, onUpdate, ctx });
          return { content: [{ type: "text", text: name }], details: { name } };
        },
      });
    }
  };
}

function makePi() {
  const tools = [];
  const handlers = new Map();
  const noOp = () => undefined;
  const pi = new Proxy({
    registerTool(tool) { tools.push(tool); },
    on(event, handler) { handlers.set(event, handler); },
    registerCommand: noOp,
    registerShortcut: noOp,
    registerMessageRenderer: noOp,
    events: { on: noOp, emit: noOp },
  }, {
    get(target, key) {
      if (key === "tools") return tools;
      if (key === "emit") return (event, ...args) => handlers.get(event)?.(...args);
      return key in target ? target[key] : noOp;
    },
  });
  return pi;
}

function createWorktreeFixture() {
  const root = mkdtempSync(join(tmpdir(), "subagents-lean-worktree-"));
  tempRoots.push(root);
  const main = join(root, "main");
  const linked = join(root, "linked");
  mkdirSync(main);
  execFileSync("git", ["init", "-q"], { cwd: main });
  writeFileSync(join(main, "README.md"), "fixture\n");
  execFileSync("git", ["add", "."], { cwd: main });
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "init"], { cwd: main });
  execFileSync("git", ["worktree", "add", "-q", "--detach", linked], { cwd: main });
  return { root, main, linked };
}

function makeLinkedWorktree() {
  return createWorktreeFixture().linked;
}

test("registers one subagent facade over the upstream tools", () => {
  assert.equal(typeof createSubagentsFacade, "function");
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream())(pi);

  assert.deepEqual(pi.tools.map((tool) => tool.name), ["subagent"]);
  assert.deepEqual(pi.tools[0].parameters.required, ["op"]);
  assert.deepEqual(pi.tools[0].parameters.properties.op.enum, ["run", "result", "steer", "reply", "help"]);
});

test("uses enabled names from real pinned upstream initialization", () => {
  const root = mkdtempSync(join(tmpdir(), "subagents-lean-types-"));
  const cwd = process.cwd();
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const globalDir = join(root, "global");
  const projectDir = join(root, "project");
  mkdirSync(join(globalDir, "agents"), { recursive: true });
  writeFileSync(join(globalDir, "agent-tool-description.md"), "Custom tool help.");
  mkdirSync(join(projectDir, ".pi", "agents"), { recursive: true });
  const enabled = ["General", "Oracle", "Researcher", "Reviewer, Senior"];
  for (const [index, name] of [...enabled, "Writer"].entries()) {
    writeFileSync(join(globalDir, "agents", `${index}.md`),
      `---\nname: "${name}"\nenabled: ${name !== "Writer"}\n---\nTest agent.\n`);
  }
  try {
    process.env.PI_CODING_AGENT_DIR = globalDir;
    process.chdir(projectDir);
    for (const toolDescriptionMode of ["full", "compact", "custom"]) {
      writeFileSync(join(globalDir, "subagents.json"), JSON.stringify({
        disableDefaultAgents: true, toolDescriptionMode,
      }));
      const pi = makePi();
      createSubagentsFacade()(pi);
      assert.deepEqual(pi.tools.map((tool) => tool.name), ["subagent"]);
      assert.equal(pi.tools[0].parameters.properties.subagent_type.description,
        "Agent type: worker, reviewer, researcher, or runner.");
      assert.deepEqual(pi.tools[0].parameters.required, ["op"]);
    }
    for (const [index, name] of enabled.entries()) {
      writeFileSync(join(projectDir, ".pi", "agents", `${index}.md`),
        `---\nname: "${name}"\nenabled: false\n---\nDisabled override.\n`);
    }
    const emptyPi = makePi();
    createSubagentsFacade()(emptyPi);
    assert.equal(emptyPi.tools[0].parameters.properties.subagent_type.description,
      "Agent type: worker, reviewer, researcher, or runner.");
  } finally {
    process.chdir(cwd);
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("subagent_type description lists the four fixed roles", () => {
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream())(pi);
  assert.equal(pi.tools[0].parameters.properties.subagent_type.description,
    "Agent type: worker, reviewer, researcher, or runner.");
});

test("run rejects non-whitelisted subagent types before the engine", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];
  for (const subagent_type of ["general-purpose", "Explore", "Plan", "orchestrator", "unknown", undefined]) {
    await assert.rejects(
      facade.execute("call-x", { op: "run", prompt: "Inspect", description: "inspect", subagent_type },
        undefined, undefined, { cwd: "C:/work" }),
      /must be one of "worker", "reviewer", "researcher", or "runner"/,
    );
  }
  await assert.rejects(
    facade.execute("call-missing", { op: "run", prompt: "Inspect", description: "inspect" },
      undefined, undefined, { cwd: "C:/work" }),
    /worker.*reviewer.*researcher.*runner/s,
  );
  assert.deepEqual(calls, []);
  for (const role of ["worker", "reviewer", "researcher", "runner"]) {
    const cwd = role === "runner" ? makeLinkedWorktree() : "C:/work";
    await facade.execute(`call-${role}`, {
      op: "run", prompt: "Inspect", description: "inspect", subagent_type: role.toUpperCase(),
    }, undefined, undefined, { cwd });
    assert.equal(calls.at(-1).params.subagent_type, role);
    pi.emit("turn_start");
  }
});

test("run forwards common fields and the complete execution context to Agent", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];
  const signal = new AbortController().signal;
  const onUpdate = () => undefined;
  const ctx = { cwd: "C:/work" };

  const result = await facade.execute(
    "call-run",
    {
      op: "run",
      prompt: "Inspect the parser",
      description: "inspect parser",
      subagent_type: "worker",
      run_in_background: true,
      inherit_context: false,
    },
    signal,
    onUpdate,
    ctx,
  );

  assert.deepEqual(calls, [{
    name: "Agent",
    callId: "call-run",
    params: {
      prompt: "Inspect the parser",
      description: "inspect parser",
      subagent_type: "worker",
      run_in_background: true,
      inherit_context: false,
    },
    signal,
    onUpdate,
    ctx,
  }]);
  assert.equal(result.details.name, "Agent");
});

test("run merges advanced JSON while direct common fields take precedence", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);

  await pi.tools[0].execute(
    "call-advanced",
    {
      op: "run",
      prompt: "Use the direct prompt",
      description: "advanced run",
      subagent_type: "worker",
      input: JSON.stringify({
        prompt: "Ignore this prompt",
        model: "openai-codex/gpt-5.6-sol",
        thinking: "high",
        max_turns: 8,
        isolation: "worktree",
        schedule: "+5m",
      }),
    },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );

  assert.deepEqual(calls[0].params, {
    prompt: "Use the direct prompt",
    model: "openai-codex/gpt-5.6-sol",
    thinking: "high",
    max_turns: 8,
    isolation: "worktree",
    schedule: "+5m",
    description: "advanced run",
    subagent_type: "worker",
    run_in_background: false,
    inherit_context: false,
  });
});

test("exposes model and thinking directly and lets them override input", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];

  assert.equal(facade.parameters.properties.model.type, "string");
  assert.equal(facade.parameters.properties.thinking.type, "string");
  assert.equal(facade.parameters.properties.model.description, undefined);
  assert.equal(facade.parameters.properties.thinking.description, undefined);
  assert.equal(Value.Check(facade.parameters, { op: "run", model: "anthropic/claude-sonnet", thinking: "high" }), true);
  assert.equal(Value.Check(facade.parameters, { op: "run", model: 1 }), false);
  assert.equal(Value.Check(facade.parameters, { op: "run", thinking: true }), false);

  await facade.execute(
    "call-direct-model",
    {
      op: "run",
      prompt: "Inspect",
      description: "inspect parser",
      subagent_type: "worker",
      model: "openai-codex/gpt-5.6-sol",
      thinking: "high",
      input: JSON.stringify({
        model: "ignored/model",
        thinking: "low",
        marker: "kept",
      }),
    },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );

  assert.deepEqual(calls[0].params, {
    prompt: "Inspect",
    description: "inspect parser",
    subagent_type: "worker",
    model: "openai-codex/gpt-5.6-sol",
    thinking: "high",
    marker: "kept",
    run_in_background: false,
    inherit_context: false,
  });

  await facade.execute(
    "call-direct-only",
    {
      op: "run",
      prompt: "Inspect",
      description: "inspect parser",
      subagent_type: "worker",
      model: "openai-codex/gpt-5.6-sol",
      thinking: "high",
    },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );

  assert.equal(calls[1].params.model, "openai-codex/gpt-5.6-sol");
  assert.equal(calls[1].params.thinking, "high");
});

test("prepareArguments infers an omitted op only from unambiguous fields", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];
  const cases = [
    [{ prompt: "Inspect", description: "inspect parser", subagent_type: "worker" }, "run", "Agent"],
    [{ agent_id: "agent-1" }, "result", "get_subagent_result"],
    [{ agent_id: "agent-1", message: "Stop" }, "steer", "steer_subagent"],
  ];

  for (const [raw, op, toolName] of cases) {
    const prepared = facade.prepareArguments(raw);
    assert.equal(prepared.op, op);
    assert.ok(Value.Check(facade.parameters, prepared));
    await facade.execute(`call-${op}`, prepared, undefined, undefined, { cwd: "C:/work" });
    assert.equal(calls.at(-1).name, toolName);
    assert.deepEqual(calls.at(-1).params, op === "run" ? { ...raw, run_in_background: false, inherit_context: false } : raw);
  }

  const explicit = { op: "help", prompt: "Inspect" };
  assert.equal(facade.prepareArguments(explicit), explicit);
  for (const ambiguous of [{}, { message: "Stop" }, { input: "{}" }, { prompt: "Inspect", agent_id: "agent-1" }, { subagent_type: "worker", agent_id: "agent-1", message: "Go" }]) {
    assert.equal(facade.prepareArguments(ambiguous), ambiguous);
    assert.equal(Value.Check(facade.parameters, ambiguous), false);
  }
});

test("prepareArguments stringifies an object input and keeps it routable", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];
  const raw = { op: "result", agent_id: "agent-1", input: { wait: true, verbose: true } };
  const rawSnapshot = structuredClone(raw);

  assert.equal(Value.Check(facade.parameters, raw), false);
  const prepared = facade.prepareArguments(raw);
  assert.deepEqual(raw, rawSnapshot);
  assert.deepEqual(prepared, { ...rawSnapshot, input: '{"wait":true,"verbose":true}' });
  assert.ok(Value.Check(facade.parameters, prepared));
  assert.deepEqual(facade.prepareArguments(prepared), prepared);

  await facade.execute("call-object-input", prepared, undefined, undefined, { cwd: "C:/work" });
  assert.deepEqual(calls.at(-1).params, { wait: true, verbose: true, agent_id: "agent-1" });

  // op inference still works once input has been stringified.
  const inferred = facade.prepareArguments({ agent_id: "agent-1", input: { wait: true } });
  assert.equal(inferred.op, "result");
  assert.equal(inferred.input, '{"wait":true}');

  // Rendering uses the same repaired arguments.
  const theme = { fg: () => "" };
  const view = facade.renderCall(raw, theme, { args: raw });
  assert.equal(view.name, "get_subagent_result");
  assert.deepEqual(view.args, { wait: true, verbose: true, agent_id: "agent-1" });
  const resultView = facade.renderResult({ content: [], details: {} }, {}, theme, { args: raw });
  assert.equal(resultView.name, "get_subagent_result");
  assert.deepEqual(resultView.context.args, view.args);

  // Non-object input is left for the original validation.
  for (const input of ["{}", 1, null]) {
    const same = { op: "result", agent_id: "agent-1", input };
    assert.equal(facade.prepareArguments(same), same);
  }
});

test("result and steer route to their original tools", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];

  await facade.execute(
    "call-result",
    { op: "result", agent_id: "agent-1", input: '{"wait":true,"verbose":true}' },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );
  await facade.execute(
    "call-steer",
    { op: "steer", agent_id: "agent-1", message: "Focus on tests" },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );

  assert.deepEqual(calls.map(({ name, params }) => ({ name, params })), [
    {
      name: "get_subagent_result",
      params: { wait: true, verbose: true, agent_id: "agent-1" },
    },
    {
      name: "steer_subagent",
      params: { agent_id: "agent-1", message: "Focus on tests" },
    },
  ]);
});

test("workflow operation is not exposed", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];
  assert.equal(Value.Check(facade.parameters, { op: "workflow", input: "{}" }), false);
  const help = await facade.execute("call-help-workflow", { op: "help", input: "workflow" }, undefined, undefined, { cwd: "C:/work" });
  assert.doesNotMatch(help.content[0].text, /SubagentWorkflow/);
  assert.match(help.content[0].text, /Unrecognized help input/);
  for (const input of ['{"operation":"run"}', '{"op":"run"}', '"run"']) {
    const jsonHelp = await facade.execute("call-help-json", { op: "help", input }, undefined, undefined, { cwd: "C:/work" });
    assert.match(jsonHelp.content[0].text, /run -> Agent/);
  }
  assert.equal(calls.length, 0);
});

test("run prompt validation enforces one 280-character limit", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];
  const run = (prompt) => facade.execute("call-prompt", {
    op: "run", prompt, description: "dispatch task", subagent_type: "worker",
  }, undefined, undefined, { cwd: "C:/work" });

  await run("调研一下竞品定价并汇总成表");
  await run(` ${'a'.repeat(280)} `);
  assert.equal(calls.length, 2);

  for (const prompt of [
    "a".repeat(281),
    "按 docs/tasks/竞品调研.md 工作。" + "背景见任务文件。".repeat(40),
    "按 docs/units/季度汇报.md 工作。" + "背景见任务文件。".repeat(40),
  ]) {
    await assert.rejects(run(prompt), (error) => {
      assert.match(error.message, /too long/);
      assert.match(error.message, /goal, scope, and acceptance criteria/);
      return true;
    });
  }
  assert.equal(calls.length, 2);
});

test("installed engine suppresses parent context files in replace mode", () => {
  const root = new URL("../", import.meta.url);
  const runner = readFileSync(
    new URL("node_modules/@tintinweb/pi-subagents/src/agent-runner.ts", root), "utf8",
  );
  assert.match(runner, /noContextFiles:\s*true/);
  assert.match(runner, /appendSystemPromptOverride:\s*\(\)\s*=>\s*\[\]/);
});


test("researcherTools defaults, overrides, and invalid values are visible", async () => {
  const { loadCustomAgents } = await jiti.import("@tintinweb/pi-subagents/src/custom-agents.ts");
  const root = mkdtempSync(join(tmpdir(), "subagents-lean-researcher-"));
  tempRoots.push(root);
  const project = join(root, "project");
  const globalDir = join(root, "global");
  mkdirSync(project);
  mkdirSync(join(globalDir, "agents"), { recursive: true });
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const agentsDir = fileURLToPath(new URL("../agents", import.meta.url));
  const load = () => loadCustomAgents(project, false, { packageDirs: [agentsDir], packageFiles: [] });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    process.env.PI_CODING_AGENT_DIR = globalDir;
    const defaultResearcher = load().get("researcher");
    assert.ok(defaultResearcher);
    assert.deepEqual(defaultResearcher.builtinToolNames, ["read", "grep", "find", "ls"]);
    assert.deepEqual(defaultResearcher.extSelectors, DEFAULT_RESEARCHER_TOOLS);
    assert.equal(defaultResearcher.mcpToolPatterns, undefined);
    assert.equal(defaultResearcher.allowedSubagents, undefined);

    const override = ["ext:custom-web/search", "mcp__web__fetch"];
    createSubagentsFacade(makeFakeUpstream(), { researcherTools: override })(makePi());
    assert.deepEqual(warnings, []);
    const overridden = load().get("researcher");
    assert.ok(overridden);
    assert.equal(overridden.sourcePath, join(globalDir, "agents", "researcher.md"));
    assert.deepEqual(overridden.builtinToolNames, ["read", "grep", "find", "ls"]);
    assert.deepEqual(overridden.extSelectors, ["ext:custom-web/search"]);
    assert.deepEqual(overridden.mcpToolPatterns, ["mcp__web__fetch"]);

    // Removing researcherTools must remove the generated override and restore the packaged default.
    const generatedPath = join(globalDir, "agents", "researcher.md");
    createSubagentsFacade(makeFakeUpstream(), {})(makePi());
    assert.equal(existsSync(generatedPath), false);
    const restored = load().get("researcher");
    assert.ok(restored);
    assert.equal(restored.sourcePath, join(agentsDir, "researcher.md"));
    assert.deepEqual(restored.extSelectors, DEFAULT_RESEARCHER_TOOLS);
    assert.equal(restored.mcpToolPatterns, undefined);

    createSubagentsFacade(makeFakeUpstream(), { researcherTools: [] })(makePi());
    const localOnly = load().get("researcher");
    assert.ok(localOnly);
    assert.equal(localOnly.extensions, false);
    assert.deepEqual(localOnly.builtinToolNames, ["read", "grep", "find", "ls"]);
    createSubagentsFacade(makeFakeUpstream(), {})(makePi());
    assert.equal(existsSync(generatedPath), false);

    // A user-authored researcher file at the same path is never removed or overwritten.
    const userContent = "---\nname: researcher\ndescription: user custom researcher\n---\nUser custom prompt.\n";
    writeFileSync(generatedPath, userContent);
    createSubagentsFacade(makeFakeUpstream(), {})(makePi());
    assert.equal(readFileSync(generatedPath, "utf8"), userContent);
    assert.equal(load().get("researcher")?.systemPrompt, "User custom prompt.");
    warnings.length = 0;
    createSubagentsFacade(makeFakeUpstream(), { researcherTools: override })(makePi());
    assert.ok(warnings.some((line) => /cannot generate researcher agent/.test(line) && /already exists/.test(line)));
    assert.equal(readFileSync(generatedPath, "utf8"), userContent);

    const worker = load().get("worker");
    assert.equal(worker.extSelectors, undefined);

    for (const researcherTools of ["ext:foo", ["web_search"], ["ext:"], [42], ["ext:foo bar"]]) {
      warnings.length = 0;
      const invalidPi = makePi();
      assert.doesNotThrow(() => createSubagentsFacade(makeFakeUpstream(), { researcherTools })(invalidPi));
      assert.deepEqual(invalidPi.tools.map((tool) => tool.name), ["subagent"]);
      assert.ok(warnings.some((line) => /pi-subagents-lean/.test(line) && /invalid researcherTools/.test(line)));
      assert.equal(readFileSync(generatedPath, "utf8"), userContent);
    }

    const validDir = join(root, "valid-agent");
    mkdirSync(validDir, { recursive: true });
    writeFileSync(join(validDir, "pi-subagents-lean.json"), JSON.stringify({ researcherTools: ["ext:file-config/search"] }));
    process.env.PI_CODING_AGENT_DIR = validDir;
    warnings.length = 0;
    const validPi = makePi();
    createSubagentsFacade()(validPi);
    assert.equal(existsSync(join(validDir, "agents", "researcher.md")), true);
    const fileConfigured = load().get("researcher");
    assert.equal(fileConfigured.sourcePath, join(validDir, "agents", "researcher.md"));
    assert.deepEqual(fileConfigured.extSelectors, ["ext:file-config/search"]);
    assert.deepEqual(warnings.filter((line) => line.includes("[pi-subagents-lean]")), []);

    const invalidDir = join(root, "invalid-agent");
    mkdirSync(invalidDir, { recursive: true });
    writeFileSync(join(invalidDir, "pi-subagents-lean.json"), JSON.stringify({ researcherTools: ["web_search"] }));
    process.env.PI_CODING_AGENT_DIR = invalidDir;
    warnings.length = 0;
    const invalidFilePi = makePi();
    assert.doesNotThrow(() => createSubagentsFacade()(invalidFilePi));
    assert.deepEqual(invalidFilePi.tools.map((tool) => tool.name), ["subagent"]);
    assert.ok(warnings.some((line) => /pi-subagents-lean/.test(line) && /invalid researcherTools/.test(line)));
    assert.equal(existsSync(join(invalidDir, "agents", "researcher.md")), false);
    assert.equal(load().get("researcher").sourcePath, join(agentsDir, "researcher.md"));
    const invalidHelp = await invalidFilePi.tools[0].execute("invalid-config-help", { op: "help" }, undefined, undefined, { cwd: root });
    assert.match(invalidHelp.content[0].text, /Subagent operations: run/);

    const failingDir = join(root, "failing-agent");
    const blockedTarget = join(failingDir, "agents", "researcher.md");
    mkdirSync(blockedTarget, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = failingDir;
    warnings.length = 0;
    const failingPi = makePi();
    assert.doesNotThrow(() => createSubagentsFacade(makeFakeUpstream(), { researcherTools: override })(failingPi));
    assert.deepEqual(failingPi.tools.map((tool) => tool.name), ["subagent"]);
    assert.ok(warnings.some((line) => /cannot generate researcher agent/.test(line) && line.includes(blockedTarget)));
    const failingHelp = await failingPi.tools[0].execute("write-failure-help", { op: "help" }, undefined, undefined, { cwd: root });
    assert.match(failingHelp.content[0].text, /Subagent operations: run/);
  } finally {
    console.warn = originalWarn;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("runner refuses non-Git directories and main checkouts, accepts linked worktrees", async () => {
  const fixture = createWorktreeFixture();
  const nonGit = mkdtempSync(join(tmpdir(), "subagents-lean-nongit-"));
  tempRoots.push(nonGit);
  try {
    const calls = [];
    const pi = makePi();
    createSubagentsFacade(makeFakeUpstream(calls))(pi);
    const facade = pi.tools[0];
    const run = (cwd) => facade.execute("call-runner", {
      op: "run", prompt: "Run tests", description: "run tests", subagent_type: "runner",
    }, undefined, undefined, { cwd });

    await assert.rejects(run(nonGit), /Git worktree/);
    await assert.rejects(run(fixture.main), /main checkout/);
    await assert.rejects(run(undefined), /Git worktree/);
    assert.equal(calls.length, 0);

    await run(fixture.linked);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params.subagent_type, "runner");
    assert.equal(calls[0].params.run_in_background, false);
  } finally {
    rmSync(nonGit, { recursive: true, force: true });
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("researcher and runner share the worker concurrency pool", async () => {
  const fixture = createWorktreeFixture();
  let seq = 0;
  const upstream = (pi) => {
    for (const name of ["Agent", "get_subagent_result", "steer_subagent", "SubagentWorkflow"]) {
      pi.registerTool({
        name,
        description: name,
        parameters: name === "Agent"
          ? Type.Object({ prompt: Type.String(), description: Type.String(), subagent_type: Type.String() })
          : Type.Object({ agent_id: Type.String() }),
        async execute() {
          return { content: [{ type: "text", text: "bg" }], details: { agentId: `agent-${++seq}`, status: "background" } };
        },
      });
    }
  };
  try {
    const pi = makePi();
    createSubagentsFacade(upstream, { maxActiveWorkers: 2 })(pi);
    const facade = pi.tools[0];
    const run = (role, callId) => facade.execute(callId, {
      op: "run", prompt: "Inspect", description: "inspect", subagent_type: role,
      run_in_background: true,
    }, undefined, undefined, { cwd: role === "runner" ? fixture.linked : "C:/work" });
    await run("worker", "call-w");
    await run("researcher", "call-r");
    await assert.rejects(run("runner", "call-run"), /concurrency limit/);
    await run("reviewer", "call-v");
    pi.emit("message_start", { message: { role: "custom", content: "<task-notification><task-id>agent-1</task-id></task-notification>" } });
    await run("runner", "call-run-2");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("help discloses the original operation schema without executing it", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);

  const result = await pi.tools[0].execute(
    "call-help",
    { op: "help", input: "run" },
    undefined,
    undefined,
    { cwd: "C:/work" },
  );
  const text = result.content[0].text;

  assert.equal(calls.length, 0);
  assert.match(text, /Agent full description/);
  assert.match(text, /"marker"/);
  assert.match(text, /Agent marker/);
});

test("rejects parameters that fail the hidden original schema", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);

  await assert.rejects(
    pi.tools[0].execute(
      "call-invalid",
      { op: "run", prompt: "Missing required fields", subagent_type: "worker" },
      undefined,
      undefined,
      { cwd: "C:/work" },
    ),
    /subagent run parameters are invalid.*description/s,
  );
  assert.equal(calls.length, 0);
});

test("makes both explicit waits discoverable without requiring help", () => {
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream())(pi);
  const facade = pi.tools[0];

  assert.match(facade.parameters.properties.run_in_background.description, /false.*waits/i);
  assert.ok(facade.promptGuidelines.some((line) => line.includes(`op=result with input '{"wait":true}'`)));
});

test("keeps provider-facing metadata within the facade budget", () => {
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream())(pi);
  const facade = pi.tools[0];
  const schema = JSON.stringify({
    name: facade.name,
    description: facade.description,
    parameters: facade.parameters,
  });
  const prompt = [facade.promptSnippet, ...(facade.promptGuidelines ?? [])]
    .filter(Boolean)
    .join("\n");

  assert.ok(schema.length + prompt.length <= 1_200, `${schema.length + prompt.length} chars`);
});

test("run delegates call and result rendering to the original Agent tool", () => {
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream())(pi);
  const facade = pi.tools[0];
  const args = {
    op: "run",
    prompt: "Inspect",
    description: "inspect code",
    subagent_type: "worker",
  };
  const theme = { fg: () => "" };
  const context = { args, isPartial: false, isError: false };

  const callView = facade.renderCall(args, theme, context);
  const result = { content: [{ type: "text", text: "done" }], details: { status: "completed" } };
  const resultView = facade.renderResult(result, { expanded: false, isPartial: false }, theme, context);

  assert.equal(callView.name, "Agent");
  assert.deepEqual(callView.args, {
    prompt: "Inspect",
    description: "inspect code",
    subagent_type: "worker",
  });
  assert.equal(resultView.name, "Agent");
  assert.deepEqual(resultView.context.args, callView.args);
});

test("validates and routes against the real pinned upstream schemas", async () => {
  const root = mkdtempSync(join(tmpdir(), "subagents-lean-real-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const calls = [];
  const { default: realUpstream } = await jiti.import("@tintinweb/pi-subagents/src/index.ts");
  const stubExecute = (pi) => realUpstream(new Proxy(pi, {
    get(target, key) {
      if (key !== "registerTool") return target[key];
      return (tool) => target.registerTool({
        ...tool,
        async execute(_callId, params) {
          calls.push({ name: tool.name, params });
          return { content: [{ type: "text", text: tool.name }], details: {} };
        },
      });
    },
  }));
  try {
    process.env.PI_CODING_AGENT_DIR = root;
    const pi = makePi();
    createSubagentsFacade(stubExecute)(pi);
    const facade = pi.tools[0];
    assert.equal(facade.parameters.properties.model.type, "string");
    assert.equal(facade.parameters.properties.model.description, undefined);
    assert.equal(facade.parameters.properties.thinking.type, "string");
    assert.equal(facade.parameters.properties.thinking.description, undefined);
    const run = (op, params) => facade.execute(op, { op, ...params }, undefined, undefined, { cwd: root });
    await run("run", {
      prompt: "p",
      description: "d",
      subagent_type: "worker",
      model: "openai-codex/gpt-5.6-sol",
      thinking: "high",
    });
    assert.equal(calls[0].params.model, "openai-codex/gpt-5.6-sol");
    assert.equal(calls[0].params.thinking, "high");
    await run("result", { agent_id: "a", input: JSON.stringify({ wait: true }) });
    await run("steer", { agent_id: "a", message: "m" });
    assert.deepEqual(calls.map((call) => call.name),
      ["Agent", "get_subagent_result", "steer_subagent"]);
    assert.equal(calls[1].params.wait, true);
    await assert.rejects(run("run", { prompt: "p", subagent_type: "worker" }), /subagent run parameters are invalid.*description/s);
    assert.equal(calls.length, 3);
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("runner rejects isolation and explicitly enabled schedule against the real pinned upstream schema", async () => {
  const root = mkdtempSync(join(tmpdir(), "subagents-lean-real-runner-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const calls = [];
  const registered = new Map();
  const { default: realUpstream } = await jiti.import("@tintinweb/pi-subagents/src/index.ts");
  const stubExecute = (pi) => realUpstream(new Proxy(pi, {
    get(target, key) {
      if (key !== "registerTool") return target[key];
      return (tool) => {
        registered.set(tool.name, tool);
        return target.registerTool({
          ...tool,
          async execute(_callId, params) {
            calls.push({ name: tool.name, params });
            return { content: [{ type: "text", text: tool.name }], details: {} };
          },
        });
      };
    },
  }));
  try {
    writeFileSync(join(root, "subagents.json"), JSON.stringify({ schedulingEnabled: true, worktreeIsolation: true }));
    process.env.PI_CODING_AGENT_DIR = root;
    const linked = makeLinkedWorktree();
    const pi = makePi();
    createSubagentsFacade(stubExecute)(pi);
    const facade = pi.tools[0];
    const run = (params) => facade.execute("call-real-runner", {
      op: "run", prompt: "Run tests", description: "run tests", subagent_type: "runner", ...params,
    }, undefined, undefined, { cwd: linked });

    assert.ok(registered.get("Agent").parameters.properties.schedule);
    assert.ok(registered.get("Agent").parameters.properties.isolation);
    await assert.rejects(
      run({ input: JSON.stringify({ schedule: "+5m" }), run_in_background: true }),
      /runner rejects schedule/i,
    );
    await assert.rejects(
      run({ input: JSON.stringify({ isolation: "worktree" }) }),
      /runner rejects isolation/i,
    );
    assert.equal(calls.length, 0);

    await run({ input: JSON.stringify({ isolation: "off" }) });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params.isolation, "off");
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("delegation policy: fresh context, no resume, foreground runs free their slot", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];
  const run = () => facade.execute("call-cap", {
    op: "run", prompt: "Inspect", description: "inspect", subagent_type: "worker",
    input: JSON.stringify({ inherit_context: true, resume: "agent-9" }),
  }, undefined, undefined, { cwd: "C:/work" });
  await run(); await assert.rejects(run(), /already resumed once/); for (let i = 0; i < 5; i++) await facade.execute("call-cap", { op: "run", prompt: "Inspect", description: "inspect", subagent_type: "worker" }, undefined, undefined, { cwd: "C:/work" });
  assert.equal(calls[0].params.inherit_context, false);
  assert.equal(calls[0].params.resume, "agent-9"); // worker resume once allowed
  assert.equal(calls.length, 6);
});

test("reviewer runs are serial: forced foreground, slot freed on completion", async () => {
  const calls = [];
  const pi = makePi();
  createSubagentsFacade(makeFakeUpstream(calls))(pi);
  const facade = pi.tools[0];
  const runReviewer = () => facade.execute("call-reviewer", {
    op: "run", prompt: "Verify", description: "verify", subagent_type: "reviewer",
    run_in_background: true,
  }, undefined, undefined, { cwd: "C:/work" });
  await runReviewer();
  assert.equal(calls[0].params.run_in_background, false);
  await runReviewer();
  assert.equal(calls.length, 2);
});

test("concurrency cap counts active background workers across turns", async () => {
  const calls = [];
  let seq = 0;
  const upstream = (pi) => {
    for (const name of ["Agent", "get_subagent_result", "steer_subagent", "SubagentWorkflow"]) {
      pi.registerTool({
        name,
        description: name,
        parameters: name === "Agent"
          ? Type.Object({ prompt: Type.String(), description: Type.String(), subagent_type: Type.String() })
          : Type.Object({ agent_id: Type.String() }),
        async execute(callId, params) {
          calls.push({ name, params });
          return name === "Agent"
            ? { content: [{ type: "text", text: "bg" }], details: { agentId: `agent-${++seq}`, status: "background" } }
            : { content: [{ type: "text", text: "done" }], details: { status: "completed" } };
        },
      });
    }
  };
  const pi = makePi();
  createSubagentsFacade(upstream)(pi);
  const facade = pi.tools[0];
  const runBg = () => facade.execute(`call-${seq}`, {
    op: "run", prompt: "Inspect", description: "inspect", subagent_type: "worker",
    run_in_background: true,
  }, undefined, undefined, { cwd: "C:/work" });
  for (let i = 0; i < 2; i++) await runBg();
  pi.emit("turn_start");
  await assert.rejects(runBg(), /concurrency limit/);
  pi.emit("message_start", { message: { role: "custom", customType: "subagent-notification", content: "<task-notification><task-id>agent-1</task-id></task-notification>" } });
  await runBg();
  await assert.rejects(runBg(), /concurrency limit/);
  await facade.execute("call-result", { op: "result", agent_id: "agent-2" },
    undefined, undefined, { cwd: "C:/work" });
  await runBg();
});

test("concurrency caps are configurable", async () => {
  let seq = 0;
  const upstream = (pi) => {
    for (const name of ["Agent", "get_subagent_result", "steer_subagent", "SubagentWorkflow"]) {
      pi.registerTool({
        name,
        description: name,
        parameters: name === "Agent"
          ? Type.Object({ prompt: Type.String(), description: Type.String(), subagent_type: Type.String() })
          : Type.Object({ agent_id: Type.String() }),
        async execute() {
          return { content: [{ type: "text", text: "bg" }], details: { agentId: `agent-${++seq}` } };
        },
      });
    }
  };
  const pi = makePi();
  createSubagentsFacade(upstream, { maxActiveWorkers: 3 })(pi);
  const facade = pi.tools[0];
  const runBg = () => facade.execute(`call-${seq}`, {
    op: "run", prompt: "Inspect", description: "inspect", subagent_type: "worker",
    run_in_background: true,
  }, undefined, undefined, { cwd: "C:/work" });
  for (let i = 0; i < 3; i++) await runBg();
  await assert.rejects(runBg(), /concurrency limit/);
});

test("notification release skips matchAll without a task-id marker", async () => {
  let seq = 0;
  const upstream = (pi) => {
    for (const name of ["Agent", "get_subagent_result", "steer_subagent", "SubagentWorkflow"]) {
      pi.registerTool({
        name,
        description: name,
        parameters: name === "Agent"
          ? Type.Object({ prompt: Type.String(), description: Type.String(), subagent_type: Type.String() })
          : Type.Object({ agent_id: Type.String() }),
        async execute() {
          return { content: [{ type: "text", text: "bg" }], details: { agentId: `agent-${++seq}`, status: "background" } };
        },
      });
    }
  };
  const pi = makePi();
  createSubagentsFacade(upstream, { maxActiveWorkers: 1 })(pi);
  const facade = pi.tools[0];
  const runBg = () => facade.execute(`call-${seq}`, {
    op: "run", prompt: "Inspect", description: "inspect", subagent_type: "worker",
    run_in_background: true,
  }, undefined, undefined, { cwd: "C:/work" });
  await runBg();
  const originalMatchAll = String.prototype.matchAll;
  let matchAllCalls = 0;
  String.prototype.matchAll = function (...args) {
    matchAllCalls++;
    return originalMatchAll.apply(this, args);
  };
  try {
    pi.emit("message_start", {
      message: { role: "custom", content: "<task-notification>no marker</task-notification>" },
    });
    assert.equal(matchAllCalls, 0);
    await assert.rejects(runBg(), /concurrency limit/);
    pi.emit("message_start", {
      message: { role: "custom", content: "<task-notification><task-id>agent-1</task-id></task-notification>" },
    });
    assert.equal(matchAllCalls, 1);
    await runBg();
  } finally {
    String.prototype.matchAll = originalMatchAll;
  }
});

