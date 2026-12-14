# pi-subagents-lean

通用三层 subagents，一个紧凑工具。个人 fork，与上游无隶属关系。

上游链：[tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents)（引擎，钉 0.26.3）→ [kunkun9527/pi-subagents-lean](https://github.com/kunkun9527/pi-subagents-lean)（lean 外壳）→ 本 fork。引擎完整文档看上游；本 README 只讲本 fork 改了什么。

## 安装

```bash
pi install git:github.com/SHAWNSVAN/pi-subagents-lean
# 或本地 checkout（先装依赖，pi install . 不会代劳）：
npm ci && pi install .
```

需要 Pi `>=1.1.0`、Node.js `>=22.19.0`。不要和原版或其他 pi-subagents 包装同时装，工具会注册两次。

## 结构

三层分工、文件交接、不绑任何 harness 和模型（改编自 [SHAWNSVAN/agent-project-template](https://github.com/SHAWNSVAN/agent-project-template)，剥掉了开发专属部分）：

- **协调者**（Pi 之外，人或另一个 agent）：只放目标和 Unit 粒度的决定。写 `docs/units/<名字>.md`，每个 Unit 启动一个编排者会话，把 Unit 文件路径交给它。
- **编排者**（Pi 主会话本身，不是 subagent）：把 Unit 拆成 `docs/tasks/<名字>.md`，派 `executor` 执行、`verifier` 验证，汇总回报。角色规则在 `docs/roles/orchestrator.md`。
- **执行者**（包内 agent）：调研、搜索本地文件、做具体工作——通用角色。工具集完整，但不能再派活，深度锁死。
- **验证者**（包内 agent）：只读、独立；只看任务文件和成果本身，逐条对照验收标准。

派活只给路径，不复述需求：外壳会拒绝不指向 `docs/tasks/*.md` 或 `docs/units/*.md` 的长 `run` prompt。短 prompt（≤280 字符）仍可直接派，方便快速调研。

把 `docs/roles/`、`docs/units/_template.md`、`docs/tasks/_template.md` 复制到项目里可定制；项目里的 `docs/roles/<角色>.md` 会被包内 agent 读作项目细则，`.pi/agents/` 下同名文件可整体覆盖包内 agent。

## 相对 kunkun9527/pi-subagents-lean 的个人修改

- 删除 `workflow` 操作，不暴露引擎的脚本编排。保留 `run` / `result` / `steer` / `help` 与参数容错。
- 通过 `pi.subagents.agents` 附带上面的 `executor` / `verifier`（编排者是主会话本身，不需要 agent 定义）。
- 上述 run prompt 路径校验。
- `subagent_type` 白名单：只放行 `executor` / `verifier`（大小写不敏感，自动归一化）。引擎自带的 general-purpose、Explore、Plan 和未知类型在外壳层就被拒绝，不进引擎、不 fallback 到 general-purpose——深度锁死是代码结构，不是 prompt 约束。
- `run` 默认前台（结果 inline 返回）；并行派活显式传 `run_in_background: true`。
- `help` 的 input 认裸字符串（`"run"`）和 JSON（`{"operation":"run"}`）；认不出的明确报错，不再静默落到通用摘要。
- 角色规则：任务文件约束优先于角色默认做法（只读任务不填「交回」一节，只在报告里交回）；executor 开始前记录工作区基线，verifier 只对照基线看新增改动，工作区本来脏不算执行者责任。
- delegation-policy 融入 facade：每轮至多派生两次、强制 fresh context（`inherit_context` 关死、`resume` 剥离），任务文件是唯一交接。
- executor 禁用 `ask_user_question`；问题经任务文件/最终消息回传。
- 通用 verifier 防护：`docs/scripts/verifier-guard.sh` 在工作区可写时拒绝启动 verifier——文件系统级、harness 无关，不用每台设备装插件。
- 文档瘦身；其余都是上游的，看上游 README。

## License

MIT。引擎 © tintinweb；lean 外壳 © kunkun9527。
