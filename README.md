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
- **Orchestrator** (the Pi main session itself, not a subagent): splits its Unit into `docs/tasks/<name>.md` files, dispatches `executor` then `verifier`, reports back. Its role rules live in `docs/roles/orchestrator.md`.
- **Executor** (shipped agent): research, local file search, and the actual work — the general-purpose role. Full toolset, but cannot dispatch further; depth is locked.
- **Verifier** (shipped agent): read-only, independent; judges only the task file and the result itself, criterion by criterion.

Dispatch by path, not by restating requirements: the facade rejects long `run` prompts that don't point at a `docs/tasks/*.md` or `docs/units/*.md` file. Short inline prompts (≤280 chars) stay allowed for quick lookups.

Copy `docs/roles/`, `docs/units/_template.md`, and `docs/tasks/_template.md` into a project to customize; a project `docs/roles/<role>.md` is read by the shipped agents as project-specific refinement, and a same-named file in `.pi/agents/` overrides a shipped agent entirely.

## Personal changes vs kunkun9527/pi-subagents-lean

- Removed the `workflow` operation; the engine's scripted orchestration is not exposed. `run` / `result` / `steer` / `help` and forgiving arguments are kept.
- Ships the `executor` / `verifier` agents above (the orchestrator is the main session, so it needs no agent definition) via `pi.subagents.agents`.
- Run-prompt path validation as described above.
- `subagent_type` whitelist: only `executor` / `verifier` (case-insensitive, normalized). The engine's built-ins (general-purpose, Explore, Plan) and unknown types are rejected in the facade before the engine sees them — no fallback to general-purpose, so dispatch depth is locked in code, not by prompt.
- `run` is foreground by default (result inline); parallel dispatch opts in with `run_in_background: true`.
- `help` accepts a bare operation (`"run"`) or JSON (`{"operation":"run"}`); unrecognized input is reported instead of silently downgraded to the generic summary.
- Role rules: task-file constraints override role defaults (a read-only task reports inline instead of filling the handoff section); the executor records a workspace baseline first and the verifier judges only changes added on top of it, so a pre-existing dirty tree is not the executor's fault.
- Delegation policy merged into the facade: at most two dispatches per turn, always fresh context (`inherit_context` forced off, `resume` stripped) — the task file is the only handoff.
- Executor cannot call `ask_user_question`; questions go back through the task file / final message.
- Generic verifier guard: `docs/scripts/verifier-guard.sh` refuses to launch a verifier in a writable workspace — filesystem-level, harness-agnostic, no per-device plugin.
- Slimmed docs; everything else is upstream's — see the upstream READMEs.

## License

MIT. Engine © tintinweb; lean facade © kunkun9527.
