# pi-strict-subagents

[English](README.md) | [简体中文](README.zh-CN.md)

自包含的 Pi subagents：四个固定角色，一个紧凑工具。这是个人 fork，与上游无隶属关系。

## 功能

- 单一 `subagent` 工具提供 `run`、`result`、`steer`、`reply` 和 `help`；不暴露脚本化的 `workflow` 操作。
- 四个固定角色：`worker`、`reviewer`、`researcher`、`runner`。角色名大小写不敏感；缺失、未知和内置类型都会在进入引擎前被拒绝。
- `agents/` 下的角色文件自包含，不依赖项目文档路径。四个角色都不能再派活给其他 subagent。
- 默认前台执行，后台运行需显式开启；reviewer 强制前台，父上下文保持 fresh，仅 worker 可 resume 一次。
- 共享 worker 池与 reviewer 池的并发上限可配置（默认一个活跃 reviewer，保持 review 串行）；后台 `worker` 和 `runner` 可通过独立通道向父代理提问。

## 安装

```bash
pi install npm:@shawn-svan/pi-strict-subagents
# 或
pi install git:github.com/SHAWNSVAN/pi-strict-subagents
```

从本地 checkout 安装时，先安装依赖再安装包：

```bash
npm ci
pi install .
```

不要与上游或其他 pi-subagents 包装同时安装，否则会重复注册工具。

## 要求

- Pi `>=1.1.0`。
- Node.js `>=22.19.0`。
- `researcher` 进行 web 查询时使用已配置的 web 工具允许列表。没有匹配的 web 工具时，它会明确报告无法进行 web 验证，不会编造来源。
- `runner` 要求当前工作目录位于链接 Git worktree 中；主 checkout 或非 Git 目录会被拒绝，上游的 `isolation: "worktree"` 与 `schedule` 选项也会被拒绝，以确保执行、gate 检查和 worktree 租约位于同一工作树。

## 用法

`subagent` 接受常用字段 `op`、`prompt`、`description`、`subagent_type`、`run_in_background`、`model`、`thinking`、`agent_id`、`message` 和 `input`。`input` 是用于高级参数的 JSON 对象字符串；直接字段会覆盖 `input` 中的同名字段。只有字段组合无歧义时才会推断缺失的 `op`；非法 JSON 或隐藏 schema 参数会明确报错。

### 角色

| 角色 | 行为 |
| --- | --- |
| `worker` | 通用执行：检查或修改文件并运行命令。拥有完整内置工具集，不能再派活给 subagent，且最多可 resume 一次。后台运行可调用 `contact_supervisor`。 |
| `reviewer` | 只读验证，仅可使用 `read`、`grep`、`find` 和 `ls`；扩展工具关闭。它依据给定的目标、范围和验收标准评估结果。始终 fresh，强制前台；默认单 reviewer 上限使 review 串行。 |
| `researcher` | 本地只读工具加上已配置的 web 搜索/抓取工具。它返回来源，区分已核实与未核实结论，并在无法进行 web 验证时明确报告。始终 fresh。 |
| `runner` | 在调用者提供的链接 Git worktree 内运行命令和测试，且只能修改该工作区内的文件；主 checkout 和非 Git 目录会被拒绝。worktree 是操作与验收边界，不是操作系统级沙箱，因此工作区外的改动会被验收判为失败。后台运行可调用 `contact_supervisor`。始终 fresh。 |

### 运行 subagent

```ts
subagent({
  op: "run",
  prompt: "Inspect the failing test, implement the smallest fix, and report verification.",
  description: "fix failing test",
  subagent_type: "worker",
})
```

直接传 `model` 和 `thinking` 可指定该次运行的模型与思考级别，并覆盖 `input` 中的同名键：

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

`prompt` 经 trim 后上限 280 个字符；超长会拒绝并提示只描述目标、范围与验收标准。`description` 是 3–5 个词的 UI 标签。`run` 默认前台；显式设置 `run_in_background: true` 以并行派生：

```ts
subagent({
  op: "run",
  prompt: "Check the documentation against the verified behavior.",
  description: "check README accuracy",
  subagent_type: "worker",
  run_in_background: true,
})
```

`reviewer` 会被强制为前台。父会话上下文永不继承（`inherit_context` 强制为 `false`）。只有 `worker` 接受 `resume`，且每个 worker 只能 resume 一次。

### 结果、引导与帮助

```ts
subagent({ op: "result", agent_id: "<id>" })
subagent({ op: "result", agent_id: "<id>", input: '{"wait":true}' })
subagent({ op: "steer", agent_id: "<id>", message: "Keep the scope unchanged." })
subagent({ op: "help", input: "run" })
```

用 `op=result` 读取后台运行结果，附加 `input: '{"wait":true}'` 可等待其完成。用 `op=steer` 向 agent 发送指导。`op=help` 输出摘要，或按 `run`、`result`、`steer`、`reply`、`contact_supervisor` 输出完整参数 schema；也接受 `{"operation":"run"}` 这类 JSON，未识别的帮助输入会明确报错。

### 联系父代理

只有后台 `worker` 和 `runner` 运行可使用 `contact_supervisor({ question, context? })`，在遇到必须由上层决定的问题时暂停。父代理会收到 `subagent-contact` follow-up 消息：空闲时被唤醒，忙碌时排队；父代理通过以下调用回复：

```ts
subagent({ op: "reply", agent_id: "<id>", message: "<answer>" })
```

`reply` 会直接解除等待中的子代理。未知 agent、没有待答问题、问题已结束都会返回明确错误。前台 worker/runner 调用会立即失败并提示子代理返回 `blocked`，不会创建等待。等待超时、子代理或父代理中止、停止或会话关闭时，子代理返回 `blocked` 并释放并发槽位。

扩展自动生成的续跑与通知消息（`subagent-contact` 唤醒与 `subagent-notification` 完成通知）以 `[AGENT-DISPATCH]` 开头，与人工输入区分。用户原始输入、子代理提问、回复与工具结果不加标记。当同一运行的最终结果/状态已经通过 `op=result` 交付给父级时，完成通知跳过；未交付过的运行仍正常通知一次。

## 配置

可选的用户配置从 Pi agent 目录下的 `pi-subagents-lean.json` 读取（默认 `~/.pi/agent`，自定义 `PI_CODING_AGENT_DIR`/`getAgentDir()` 时跟随实际目录）。JSON 格式错误时会警告并回退默认值。修改文件后需 reload Pi。

| 键 | 默认值 | 行为 |
| --- | --- | --- |
| `maxActiveWorkers` | `2` | 共享 `worker`/`researcher`/`runner` 池的活跃运行上限。数字先向下取整；取整后必须在 1 到 16 之间，否则使用默认值。 |
| `maxActiveReviewers` | `1` | `reviewer` 活跃运行上限。数字先向下取整；取整后必须在 1 到 16 之间，否则使用默认值。 |
| `maxSubagentSpawnsPerRun` | `64` | 单次用户触发的父运行中累计 `op=run` 派发上限。必须为正整数；非法值会警告并回退到 `64`。仅在新的用户请求开始时重置，内部重试、自定义唤醒和完成通知不重置；被拒绝的调用与完成都不会消耗或退还预算。 |
| `gateTimeoutMinutes` | `10` | 每个宿主执行 runner gate 检查命令的超时时间。必须为正有限数字；非法值会警告并回退到 `10`。 |
| `runnerGates` | 无 | 仓库级 runner gate 策略，以 Git canonical 绝对 common directory 为键。每项包含强制的 `defaults`（检查名）与 `checks`（名称到 shell 命令）。runner 高级输入 `{"checks":["name"]}` 只能在 defaults 之后追加去重后的已配置名称；原始命令、旧版 `gate`、未知名称、非法策略以及非 runner 的 `checks` 都在派发前拒绝。没有匹配策略或没有选中检查时明确为 unverified。 |
| `contactTimeoutMinutes` | `20` | 等待中的 `contact_supervisor` 问题超时时间。必须为正有限数字；非正数或非法值会警告并回退到 `20`。 |
| `researcherTools` | 内置允许列表 | 合法的 `ext:<extension>[/<tool>]` 或 `mcp__<tool>` selector 数组，用于替换 researcher 的 web 工具允许列表。非法值会告警并回退到内置 researcher agent，其他工具仍可用。 |

默认 `researcherTools` 允许列表为：

```text
ext:pi-web-access-lean/web_access
ext:pi-web-access/web_search
ext:pi-web-access/source_check
ext:pi-web-access/fetch_content
ext:pi-web-access/get_search_content
```

runner 策略示例（键为 Git canonical common directory；兄弟链接 worktree 共享该策略）：

```json
{"runnerGates":{"/project/.git":{"defaults":["test"],"checks":{"test":"npm test","lint":"npm run lint"}}}}
```

每个选中的检查都通过平台 shell 在链接 worktree 中运行一次。宿主在派发前记录 `git write-tree` 基线，并在子代理结束后及每个检查后比较暂存区索引；非零退出、信号、超时、中止或索引变化都判失败。结果携带 `details.gate`，包含检查名、结论、计时、退出/终止状态和索引结论；失败会设置 `isError` 与错误状态，保留子代理结果，并仅展示有界输出而不保存原始日志。后台通知与结果查询等待同一个唯一结论；查询会取消待发送通知，且不会重跑检查。重新加载时只恢复分支上按 agent ID 记录的结构化回执（可按 ID 或 handle 查询）；未完成、被中断、格式错误或缺失的证据保持 unverified，不会重跑检查，回执也不保存命令输出。

`researcherTools` 与默认允许列表不同时，外壳会在 Pi agent 目录生成 `researcher.md`（默认路径为 `~/.pi/agent/agents/researcher.md`）。移除该配置、恢复默认允许列表或 `researcherTools` 非法时，会删除这个生成文件。用户自行编写的 `researcher.md` 不会被覆盖或删除；冲突的自定义配置或生成文件写入失败会告警，插件继续加载且其他工具仍可用。

## 上游与本 fork 的差异

本项目是个人 fork，与上游无隶属关系。上游链：[tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents)（引擎，钉在 `0.27.0`）→ [kunkun9527/pi-subagents-lean](https://github.com/kunkun9527/pi-subagents-lean)（lean 外壳）→ 本 fork。引擎完整文档仍在上游；本 README 聚焦本 fork。

本 fork 相对上游 lean 外壳做了以下修改：

- 单一紧凑 `subagent` 外壳提供 `run`、`result`、`steer`、`reply`、`help`；移除 `workflow`。
- 通过 `pi.subagents.agents` 附带四个固定自包含角色（`worker`、`reviewer`、`researcher`、`runner`）；在派发前拒绝内置、未知和缺失角色类型。
- 增加角色边界：只读 reviewer、仅限链接 worktree 的 runner、worker/runner 后台联系父代理，以及可配置的 researcher 工具。
- 强制 trim 后 280 字符的 prompt 上限（无路径规则）、默认前台、后台显式开启、不继承父上下文、worker 仅一次 resume、reviewer 强制前台（默认串行），以及可配置并发上限。
- 增加直接的 `op=reply` 处理、`contact_supervisor` 超时清理、容错参数推断、JSON `input` 合并，以及明确的 help/schema 报错。
- 扩展自动生成的续跑/通知消息带 `[AGENT-DISPATCH]` 标记；已通过 `op=result` 交付终态的运行跳过完成通知。

## 开发

```bash
npm ci
npm run check
```

`npm run check` 会运行 `tsc -p tsconfig.json` 做类型检查，并运行 `node --test tests/*.test.mjs` 执行测试。

## 许可证

MIT。引擎 © tintinweb；lean 外壳 © kunkun9527。
