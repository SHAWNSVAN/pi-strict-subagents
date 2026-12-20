# pi-subagents-lean

Self-contained subagents for Pi: four fixed roles behind one compact tool. Personal fork; not affiliated with upstream.

Upstream chain: [tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents) (engine, pinned 0.26.3) → [kunkun9527/pi-subagents-lean](https://github.com/kunkun9527/pi-subagents-lean) (lean facade) → this fork. Full engine docs live upstream; this README only covers what this fork changes.

## Install

```bash
pi install git:github.com/SHAWNSVAN/pi-subagents-lean
# or, from a local checkout (install dependencies first — pi install . does not):
npm ci && pi install .
```

Requires Pi `>=1.1.0` and Node.js `>=22.19.0`. Don't install it alongside upstream or another pi-subagents wrapper, or the tools register twice.

## Roles

The facade accepts exactly four role names (case-insensitive) and rejects built-in, unknown, or missing types before the engine sees them:

- **worker**: general-purpose work — edit files, run commands, inspect the workspace. Full built-in tools; cannot dispatch subagents.
- **reviewer**: independent, read-only verification with only `read`, `grep`, `find`, `ls`. Extension tools are disabled; it checks the result against the stated goal, scope, and acceptance criteria.
- **researcher**: read-only local tools plus web search/fetch tools, returning conclusions with sources and explicitly marked unverified items. Default allowlist: `ext:pi-web-access-lean/web_access`, `ext:pi-web-access/web_search`, `ext:pi-web-access/source_check`, `ext:pi-web-access/fetch_content`, `ext:pi-web-access/get_search_content`. Override with `researcherTools` in `~/.pi/agent/pi-subagents-lean.json`. If no web tool is available it reports that web verification is impossible instead of inventing sources.
- **runner**: runs commands and tests and may edit files inside the caller-supplied linked Git worktree. It refuses to run from a main checkout or a non-Git directory. The worktree is an operational and review boundary, not an OS-level sandbox; changes outside the supplied workspace are acceptance failures.

Roles are self-contained agent files under `agents/`; they do not depend on any project document template or path. None of the four roles may dispatch another subagent.

## Dispatch rules

- `subagent run` prompts are accepted up to 280 trimmed characters. Longer prompts are rejected with guidance to describe only the goal, scope, and acceptance criteria.
- Only `worker` may be resumed, once. `reviewer`, `researcher`, and `runner` always run fresh.
- `run` defaults to foreground; parallel dispatch opts in with `run_in_background: true`. `reviewer` is forced foreground and serial.
- Concurrency uses the worker pool (default 2 active runs across `worker`/`researcher`/`runner`) and the reviewer pool (default 1 active reviewer). Override in `~/.pi/agent/pi-subagents-lean.json` with `maxActiveWorkers` / `maxActiveReviewers` (reload to apply).
- `researcher` defaults to the web tool allowlist above; `researcherTools` in `~/.pi/agent/pi-subagents-lean.json` overrides it and must be an array of valid `ext:` or `mcp__` selectors. Invalid values fail visibly.

## Personal changes vs kunkun9527/pi-subagents-lean

- Removed the `workflow` operation; the engine's scripted orchestration is not exposed. `run` / `result` / `steer` / `help`, one `subagent` facade, and forgiving arguments are kept.
- Ships the four fixed agents (`worker`, `reviewer`, `researcher`, `runner`) via `pi.subagents.agents`, with self-contained prompts and no project-template dependency.
- Dispatch whitelist rejects built-ins and unknown roles before the engine.
- Prompt validation enforces a single 280-character limit and no path rule.
- `run` defaults to foreground; parallel dispatch opts in with `run_in_background: true`.
- Delegation policy: fresh context (`inherit_context` forced off), worker-only one-time resume, reviewer forced foreground and serial, and configurable concurrency caps.
- `help` accepts `{"operation":"run"}` JSON and reports unrecognized input instead of silently downgrading.

## License

MIT. Engine © tintinweb; lean facade © kunkun9527.
