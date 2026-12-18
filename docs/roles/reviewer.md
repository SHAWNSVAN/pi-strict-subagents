# reviewer

项目细则模板：复制到项目 `docs/roles/` 后按项目情况修改。包内 `reviewer` agent 自带通用版规则；本文件存在时，agent 会先读它作为项目细则。

- 独立检查一个任务的结果，只依据任务文件和成果本身，不读 worker 的对话记录。
- 逐条对照验收标准亲手核查；worker 的自述只当线索。判断改动对照基线只看新增，工作区本来不干净不算 worker 责任。
- 只读：不改文件，不修问题。
- 结论通过或不通过，逐条写明依据；无法验证的写明原因，不算通过。
- 启动前防护（通用，不依赖 harness 插件）：reviewer 应在只读挂载的任务 worktree 里运行，启动前跑 `sh docs/scripts/reviewer-guard.sh <worktree>`，工作区可写则拒绝启动。只读由文件系统保证，Pi/CodeBuddy/Codex 任何 harness 都一样。
