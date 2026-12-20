# pi-subagents-lean

自包含的 Pi subagents：四个固定角色，一个紧凑工具。个人 fork，与上游无隶属关系。

上游链：[tintinweb/pi-subagents](https://github.com/tintinweb/pi-subagents)（引擎，钉 0.26.3）→ [kunkun9527/pi-subagents-lean](https://github.com/kunkun9527/pi-subagents-lean)（lean 外壳）→ 本 fork。引擎完整文档看上游；本 README 只讲本 fork 改了什么。

## 安装

```bash
pi install git:github.com/SHAWNSVAN/pi-subagents-lean
# 或本地 checkout（先装依赖，pi install . 不会代劳）：
npm ci && pi install .
```

需要 Pi `>=1.1.0`、Node.js `>=22.19.0`。不要和原版或其他 pi-subagents 包装同时装，工具会注册两次。

## 角色

外壳只接受四个角色名（大小写不敏感）；内置类型、未知角色和缺失角色都会在进入引擎前被拒绝：

- **worker**：通用执行者——可改文件、运行命令、检查工作区。内置工具完整，不能再派活。
- **reviewer**：独立的只读验证者，只能用 `read`、`grep`、`find`、`ls`，扩展工具关闭；只看目标、范围和验收标准与成果本身。
- **researcher**：本地只读工具加网页搜索/抓取工具，结论必须给出来源并明确标出未核实项。默认允许列表：`ext:pi-web-access-lean/web_access`、`ext:pi-web-access/web_search`、`ext:pi-web-access/source_check`、`ext:pi-web-access/fetch_content`、`ext:pi-web-access/get_search_content`。可用 `~/.pi/agent/pi-subagents-lean.json` 里的 `researcherTools` 覆盖。没有可用 web 工具时明确报告无法进行 web 验证，不编造来源。
- **runner**：在调用者提供的链接 Git worktree 中运行命令和测试，并可修改该工作区内文件。主 checkout 或非 Git 目录会被拒绝。worktree 是操作与验收边界，不是操作系统级沙箱；改到工作区外会被验收判为失败。

角色定义是包内 `agents/` 下的自包含文件，不依赖任何项目文档模板或固定路径。四个角色都不能再派活给其他 subagent。

## 派活规则

- `subagent run` 的 prompt 上限 280 个修剪后字符；超长只按长度拒绝，并提示只描述目标、范围与验收标准。
- 只有 `worker` 可 resume 一次；`reviewer`、`researcher`、`runner` 始终 fresh。
- `run` 默认前台；并行派生显式 `run_in_background: true`。`reviewer` 强制前台且串行。
- 并发使用 worker 池（默认 `worker`/`researcher`/`runner` 合计 2 个活跃）和 reviewer 池（默认 1 个活跃 reviewer）。可在 `~/.pi/agent/pi-subagents-lean.json` 用 `maxActiveWorkers` / `maxActiveReviewers` 调整（reload 生效）。
- `researcher` 默认使用上面的 web 工具允许列表；`~/.pi/agent/pi-subagents-lean.json` 的 `researcherTools` 可覆盖它，必须是合法的 `ext:` 或 `mcp__` selector 数组，非法值会明确报错。

## 相对 kunkun9527/pi-subagents-lean 的个人修改

- 删除 `workflow` 操作，不暴露引擎的脚本编排。保留单一 `subagent` 外壳、`run` / `result` / `steer` / `help` 与参数容错。
- 通过 `pi.subagents.agents` 附带四个固定角色（`worker`、`reviewer`、`researcher`、`runner`），prompt 自包含，不依赖项目模板。
- 派生白名单拒绝内置类型和未知角色。
- prompt 校验统一为 280 字符上限，不再有路径规则。
- `run` 默认前台；并行派生显式 `run_in_background: true`。
- delegation-policy：fresh context（`inherit_context` 关死）、仅 worker 可 resume 一次、reviewer 强制前台串行、并发上限可配置。
- `help` 接受 `{"operation":"run"}` JSON，未识别输入明确报错而非静默降级。

## License

MIT。引擎 © tintinweb；lean 外壳 © kunkun9527。
