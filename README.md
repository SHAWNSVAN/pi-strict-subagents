# pi-strict-subagents

[English](README.md) | [简体中文](README.zh-CN.md)

Self-contained subagents for Pi: four fixed roles behind one compact tool. This is a personal fork and is not affiliated with upstream.

## Features

- One `subagent` tool for `run`, `result`, `steer`, `reply`, and `help`; the scripted `workflow` operation is not exposed.
- Four fixed roles: `worker`, `reviewer`, `researcher`, and `runner`. Role names are case-insensitive; missing, unknown, and built-in types are rejected before the engine sees them.
- Self-contained role files under `agents/`, with no dependency on a project document path. None of the four roles can dispatch another subagent.
- Foreground execution by default, opt-in background runs, a forced-foreground reviewer, fresh parent context, and worker-only one-time resume.
- Configurable concurrency caps for shared worker and reviewer pools (one active reviewer by default, keeping review runs serial), plus a background-only parent question channel for `worker` and `runner`.

## Install

```bash
pi install npm:@shawn-svan/pi-strict-subagents
# or
pi install git:github.com/SHAWNSVAN/pi-strict-subagents
```

From a local checkout, install dependencies before installing the package:

```bash
npm ci
pi install .
```

Do not install upstream or another pi-subagents wrapper alongside this package; the tools would be registered twice.

## Requirements

- Pi `>=1.1.0`.
- Node.js `>=22.19.0`.
- `researcher` uses the configured web tool allowlist for web lookup. If no matching web tool is available, it reports that web verification is impossible instead of inventing sources.
- `runner` requires the active working directory to be inside a linked Git worktree. A main checkout or non-Git directory is rejected, as are upstream `isolation: "worktree"` and `schedule` options so execution, gate checks, and the worktree lease stay in the same worktree.

## Usage

`subagent` accepts the common fields `op`, `prompt`, `description`, `subagent_type`, `run_in_background`, `model`, `thinking`, `agent_id`, `message`, and `input`. `input` is a JSON object string for advanced parameters; direct fields override matching keys in `input`. Missing `op` is inferred only from unambiguous run or agent fields, and invalid JSON or hidden-schema parameters fail visibly.

### Roles

| Role | Behavior |
| --- | --- |
| `worker` | General-purpose execution: inspect or edit files and run commands. It has the full built-in tool set, cannot dispatch subagents, and may be resumed once. Background runs can call `contact_supervisor`. |
| `reviewer` | Read-only verification with only `read`, `grep`, `find`, and `ls`; extension tools are disabled. It evaluates the result against the supplied goal, scope, and acceptance criteria. It is always fresh and forced foreground; the default one-reviewer cap makes review runs serial. |
| `researcher` | Read-only local tools plus the configured web search/fetch tools. It returns sources, separates verified from unverified claims, and reports when web verification is impossible. It is always fresh. |
| `runner` | Runs commands and tests and may edit files only inside the caller-supplied linked Git worktree; main checkouts and non-Git directories are rejected. The worktree is an operational and acceptance boundary, not an OS-level sandbox, so changes outside it are acceptance failures. Background runs can call `contact_supervisor`. It is always fresh. |

### Run a subagent

```ts
subagent({
  op: "run",
  prompt: "Inspect the failing test, implement the smallest fix, and report verification.",
  description: "fix failing test",
  subagent_type: "worker",
})
```

Pass `model` and `thinking` directly to choose the run's model and thinking level; they override matching keys in `input`:

```ts
subagent({
  op: "run",
  prompt: "Inspect the failing test and report verification.",
  description: "inspect failing test",
  subagent_type: "worker",
  model: "openai-codex/gpt-5.6-sol",
  thinking: "high",
})
```

`prompt` is limited to 280 characters after trimming; longer prompts are rejected with guidance to describe only the goal, scope, and acceptance criteria. `description` is a 3–5 word UI label. `run` is foreground by default. Use `run_in_background: true` to dispatch parallel work:

```ts
subagent({
  op: "run",
  prompt: "Check the documentation against the verified behavior.",
  description: "check README accuracy",
  subagent_type: "worker",
  run_in_background: true,
})
```

`reviewer` requests are forced foreground. Parent conversation context is never inherited (`inherit_context` is forced to `false`). Only `worker` accepts a `resume` parameter, and each worker can be resumed only once.

### Results, steering, and help

```ts
subagent({ op: "result", agent_id: "<id>" })
subagent({ op: "result", agent_id: "<id>", input: '{"wait":true}' })
subagent({ op: "steer", agent_id: "<id>", message: "Keep the scope unchanged." })
subagent({ op: "help", input: "run" })
```

Use `op=result` to read a background run's result, adding `input: '{"wait":true}'` to wait for completion. Use `op=steer` to send guidance to an agent. `op=help` prints the summary or the full parameter schema for `run`, `result`, `steer`, `reply`, or `contact_supervisor`; JSON such as `{"operation":"run"}` is also accepted, while unrecognized help input is reported explicitly.

### Contacting the parent

Only background `worker` and `runner` runs can use `contact_supervisor({ question, context? })` to pause for a blocked decision. The parent receives a `subagent-contact` follow-up message, waking it when idle or queuing while busy, and replies with:

```ts
subagent({ op: "reply", agent_id: "<id>", message: "<answer>" })
```

`reply` settles the waiting child directly. Unknown agents, agents with no pending question, and already-settled questions return explicit errors. Foreground worker/runner calls fail immediately and instruct the child to return `blocked`; no wait is created. Pending waits return `blocked` and release their concurrency slot on timeout, child or parent abort, stop, or session shutdown.

Extension-generated follow-up and notification messages (`subagent-contact` wakes and `subagent-notification` completion notices) begin with `[AGENT-DISPATCH]` so they are distinguishable from human input. User prompts, child questions, replies, and tool results are not marked. A completion notice is skipped when the same run's terminal result/status was already delivered to the parent through `op=result`; runs whose outcome was not delivered still notify once.

## Configuration

Optional user configuration is read from `pi-subagents-lean.json` in the Pi agent directory (`~/.pi/agent` by default, or `PI_CODING_AGENT_DIR`/`getAgentDir()` when customized). Malformed JSON warns and falls back to defaults. Reload Pi after changing the file.

| Key | Default | Behavior |
| --- | --- | --- |
| `maxActiveWorkers` | `2` | Active-run cap for the shared `worker`/`researcher`/`runner` pool. Numbers are floored; the result must be between 1 and 16, or this default is used. |
| `maxActiveReviewers` | `1` | Active-run cap for `reviewer`. Numbers are floored; the result must be between 1 and 16, or this default is used. |
| `maxSubagentSpawnsPerRun` | `64` | Cumulative `op=run` dispatch limit for one user-triggered parent run. Must be a positive integer; invalid values warn and fall back to `64`. Resets on a new user request, not on internal retries, custom wakes, or completions; rejections and completions neither consume nor refund budget. |
| `gateTimeoutMinutes` | `10` | Timeout for each host-run runner gate check command. Must be a positive finite number; invalid values warn and fall back to `10`. |
| `runnerGates` | none | Repository runner gate policy keyed by the canonical absolute Git common directory. Each entry has mandatory `defaults` (check names) and `checks` (name to shell command). Runner advanced input `{"checks":["name"]}` only adds distinct configured names after defaults; raw commands, legacy `gate`, unknown names, invalid policy, and non-runner `checks` are rejected before dispatch. No matching policy or no selected checks means unverified. |
| `contactTimeoutMinutes` | `20` | Wait limit for a pending `contact_supervisor` question. Must be a positive finite number; non-positive or malformed values warn and fall back to `20`. |
| `researcherTools` | built-in allowlist | Array of valid `ext:<extension>[/<tool>]` or `mcp__<tool>` selectors that replaces the researcher's web tool allowlist. Invalid values warn, fall back to the packaged researcher agent, and leave other tools available. |

The default `researcherTools` allowlist is:

```text
ext:pi-web-access-lean/web_access
ext:pi-web-access/web_search
ext:pi-web-access/source_check
ext:pi-web-access/fetch_content
ext:pi-web-access/get_search_content
```

Example runner policy (key is the canonical Git common directory; sibling linked worktrees share it):

```json
{"runnerGates":{"/project/.git":{"defaults":["test"],"checks":{"test":"npm test","lint":"npm run lint"}}}}
```

Each selected check runs once through the platform shell in the linked worktree. The host captures `git write-tree` before dispatch and compares the staged index after the child and after each check; nonzero exit, signal, timeout, abort, or an index change fails. Results carry `details.gate` with check names, verdict, timing, exit/kill state, and index conclusion; failure sets `isError` and error status, retains the child result, and bounds visible output without saving raw logs. Background notices and result lookups wait for the same single verdict; a lookup cancels a pending notice and never reruns checks. Reload restores only the structured branch receipts keyed by agent ID (lookup by ID or handle); pending, interrupted, malformed, or missing evidence stays unverified without rerunning checks, and receipts never store command output.

When `researcherTools` differs from the default, the facade materializes a generated `researcher.md` in the Pi agent directory (`~/.pi/agent/agents/researcher.md` by default). Removing the override, restoring the default, or supplying an invalid `researcherTools` value removes that generated file. A user-authored `researcher.md` is never overwritten or removed; conflicting custom configuration or a generation write failure warns and keeps the plugin loaded with other tools available.

## Upstream and fork changes

This project is a personal fork and is not affiliated with upstream. Upstream chain: [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) (engine, pinned `0.27.0`) → [kunkun9527/pi-subagents-lean](https://github.com/kunkun9527/pi-subagents-lean) (lean facade) → this fork. Engine documentation remains upstream; this README focuses on this fork.

This fork makes the following changes to the upstream lean facade:

- Exposes one compact `subagent` facade for `run`, `result`, `steer`, `reply`, and `help`; removes `workflow`.
- Ships four fixed self-contained agents (`worker`, `reviewer`, `researcher`, `runner`) through `pi.subagents.agents`; rejects built-in, unknown, and missing role types before dispatch.
- Adds role boundaries: read-only reviewer, linked-worktree-only runner, background worker/runner parent contact, and configurable researcher tools.
- Enforces a 280-character trimmed prompt limit (no path rule), foreground default, opt-in background runs, no inherited parent context, one-time worker resume, forced-foreground reviewer (serial by default), and configurable concurrency caps.
- Adds direct `op=reply` handling, `contact_supervisor` timeout cleanup, forgiving argument inference, JSON `input` merging, and explicit help/schema errors.
- Marks extension-generated follow-up and notification messages with `[AGENT-DISPATCH]` and skips completion notices already delivered through `op=result`.

## Development

```bash
npm ci
npm run check
```

`npm run check` runs `tsc -p tsconfig.json` for type checking and `node --test tests/*.test.mjs` for tests.

## License

MIT. Engine © tintinweb; lean facade © kunkun9527.
