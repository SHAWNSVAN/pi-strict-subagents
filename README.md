# pi-subagents-lean

Generic three-layer subagents for Pi, behind one compact tool. Personal fork; not affiliated with upstream.

Upstream chain: [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) (engine, pinned 0.26.3) → [kunkun9527/pi-subagents-lean](https://github.com/kunkun9527/pi-subagents-lean) (lean facade) → this fork. Full engine docs live upstream; this README only covers what this fork changes.

## Install

```bash
pi install git:github.com/SHAWNSVAN/pi-subagents-lean
# or, from a local checkout (install dependencies first — pi install . does not):
npm ci && pi install .
```

Requires Pi `>=1.1.0` and Node.js `>=22.19.0`. Don't install it alongside upstream or another pi-subagents wrapper, or the tools register twice.

## Structure

Three layers, file-based handoff, no harness or model pinned anywhere (adapted from [SHAWNSVAN/agent-project-template](https://github.com/SHAWNSVAN/agent-project-template), stripped of its development-specific parts):

- **Coordinator** (outside Pi — a person or another agent): goals and Unit-level decisions only. Writes `docs/units/<name>.md`, starts one orchestrator session per Unit and hands it the Unit file path.
- **Orchestrator** (the Pi main session itself, not a subagent): splits its Unit into `docs/tasks/<name>.md` files, dispatches `worker` then `reviewer`, reports back. Its role rules live in `docs/roles/orchestrator.md`.
- **Worker** (shipped agent): research, local file search, and the actual work — the general-purpose role. Full toolset, but cannot dispatch further; depth is locked.
- **Reviewer** (shipped agent): read-only, independent; judges only the task file and the result itself, criterion by criterion.

Dispatch by path, not by restating requirements: the facade rejects long `run` prompts that don't point at a `docs/tasks/*.md` or `docs/units/*.md` file. Short inline prompts (≤280 chars) stay allowed for quick lookups.

Copy `docs/roles/`, `docs/units/_template.md`, and `docs/tasks/_template.md` into a project to customize; a project `docs/roles/<role>.md` is read by the shipped agents as project-specific refinement, and a same-named file in `.pi/agents/` overrides a shipped agent entirely.

## Personal changes vs kunkun9527/pi-subagents-lean

- Removed the `workflow` operation; the engine's scripted orchestration is not exposed. `run` / `result` / `steer` / `help` and forgiving arguments are kept.
- Ships the `worker` / `reviewer` agents above (the orchestrator is the main session, so it needs no agent definition) via `pi.subagents.agents`.
- Run-prompt path validation as described above.
- Dispatch whitelist: only `worker` / `reviewer` may run; built-in types and unknown types (which fall back to general-purpose) are rejected in the facade, so depth is locked structurally.
- `run` defaults to foreground; parallel dispatch opts in with `run_in_background: true`.
- Delegation policy merged into the facade: concurrency caps (default 2 active workers, 1 reviewer forced foreground; override in `~/.pi/agent/pi-subagents-lean.json` via `maxActiveWorkers` / `maxActiveReviewers`, reload to apply), fresh context (`inherit_context` forced off; a worker may be resumed once for rework, reviewers always stay fresh) — the task file is the only handoff.
- Worker cannot call `ask_user_question`; questions go back through the task file / final message.
- Task constraints override role defaults; worker records a workspace baseline and the reviewer judges only new changes against it.
- `help` accepts `{"operation":"run"}` JSON and reports unrecognized input instead of silently downgrading.
- Generic reviewer guard: `docs/scripts/reviewer-guard.sh` refuses to launch a reviewer in a writable workspace — filesystem-level, harness-agnostic, no per-device plugin.
- Slimmed docs; everything else is upstream's — see the upstream READMEs.

## License

MIT. Engine © tintinweb; lean facade © kunkun9527.
