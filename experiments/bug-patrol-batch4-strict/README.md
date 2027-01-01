# Bug Patrol #25 实验记录（pi-strict-subagents）

- 基线仓库：`/Users/svan/1developspace/pi-extensions/pi-strict-subagents`
- 基线 SHA：`25617120ed6d2ed462f9954ef7f7286da55c2908`
- 候选修复 worktree：`/Users/svan/orca/workspaces/pi-strict-subagents/bug-patrol-batch4-strict`
- 分支：`SHAWNSVAN/bug-patrol-batch4-strict`
- 探针：本目录 `verify-25.mjs`（与共享证据 `.../bug-patrol-validation/evidence/strict/verify-25.mjs` 同内容）
- 运行环境：macOS（darwin），Node `v26.15.1`

## 复跑命令

基线（3 次重复）：

```sh
REPO=/Users/svan/1developspace/pi-extensions/pi-strict-subagents \
DEPS=/Users/svan/1developspace/pi-extensions/pi-strict-subagents/node_modules \
  node /Users/svan/orca/workspaces/pi-extensions/bug-patrol-validation-orchestrator/svan-pi-extensions/.rope/issues/bug-patrol-validation/evidence/strict/verify-25.mjs \
  > experiments/bug-patrol-batch4-strict/baseline-25.json
# 重复 2、3 分别写入 baseline-25-repeat2.json、baseline-25-repeat3.json
```

候选（3 次重复；worktree 无 `node_modules`，通过 `NODE_PATH` 复用主工作树依赖，未修改依赖）：

```sh
REPO=/Users/svan/orca/workspaces/pi-strict-subagents/bug-patrol-batch4-strict \
DEPS=/Users/svan/1developspace/pi-extensions/pi-strict-subagents/node_modules \
NODE_PATH=/Users/svan/1developspace/pi-extensions/pi-strict-subagents/node_modules \
  node /Users/svan/orca/workspaces/pi-extensions/bug-patrol-validation-orchestrator/svan-pi-extensions/.rope/issues/bug-patrol-validation/evidence/strict/verify-25.mjs \
  > experiments/bug-patrol-batch4-strict/candidate-25.json
# 重复 2、3 分别写入 candidate-25-repeat2.json、candidate-25-repeat3.json
```

## 场景配置

每个场景新建临时 Git 仓库与 linked worktree，通过真实 `createSubagentsFacade` runner 路径运行门禁命令。

| 场景 | 配置 | 说明 |
| --- | --- | --- |
| `normalExit` | `gateTimeoutMinutes=1` | 正常退出 `exit 0` 对照 |
| `timeout` | `gateTimeoutMinutes=0.002`（120ms） | 子进程 `setTimeout(...,10000)`，验证超时终止 |
| `stdoutDelayedSameGroup` | `gateTimeoutMinutes=0.1`（6s） | 父进程退出，同进程组孙进程继承 stdout 并存活 800ms；正常路径对照 |
| `stdoutDelayedEscapedGroup` | `gateTimeoutMinutes=0.005`（300ms） | 父进程退出，`detached:true` 孙进程继承 stdout 并存活 2500ms；观测窗 1200ms，观测后 SIGKILL 孙进程清理 |

## 结果汇总

### 正常路径与小型超时对照（三次均一致）

| 场景 | 基线耗时 | 候选耗时 | 结果 |
| --- | --- | --- | --- |
| `normalExit` | 202–212ms | 108–116ms | 基线/候选均 `settled=true`、`gate.verdict=passed`、租约 `free` |
| `timeout`（120ms） | 214–227ms | 173–178ms | 基线/候选均 `settled=true`、check `timeout`、`timedOut=true`、`killed=true`、`signal=SIGTERM`、租约 `free` |
| `stdoutDelayedSameGroup` | 1097–1341ms | 964–983ms | 基线/候选均等待 stdout 关闭（`delayedUntilPipeClose=true`）、`gate.verdict=passed`、租约 `free` |

### 逃逸进程组孙进程持住 stdout（`stdoutDelayedEscapedGroup`，300ms 超时）

| 样本 | 观测窗 1200ms 时耗时 | dispatch 结算 | 租约探针 | `op=result` 探针 | 孙进程存活 | 清理后 gate |
| --- | --- | --- | --- | --- | --- | --- |
| 基线 run1 | 1222ms | 未结算 | held（busy） | pending | true | `failed` / `timeout`（清理后 1747ms 才结算） |
| 基线 run2 | 1203ms | 未结算 | held（busy） | pending | true | `failed` / `timeout`（清理后 1670ms） |
| 基线 run3 | 1203ms | 未结算 | held（busy） | pending | true | `failed` / `timeout`（清理后 1635ms） |
| 候选 run1 | 360ms | fulfilled | free（后续任务可派） | fulfilled | true | `failed` / `timeout`（清理后 412ms） |
| 候选 run2 | 368ms | fulfilled | free（后续任务可派） | fulfilled | true | `failed` / `timeout`（清理后 413ms） |
| 候选 run3 | 354ms | fulfilled | free（后续任务可派） | fulfilled | true | `failed` / `timeout`（清理后 395ms） |

候选逃逸场景 gate 记录：`durationMs=325–327`（接近配置的 300ms 超时），`verdict=failed`，check `verdict=timeout`、`timedOut=true`、`killed=true`、`exitCode=0`、`signal=null`，持久化 gate 1 条；观测窗内孙进程仍存活且持有 stdout，证明返回不依赖其自然退出。基线同一观测窗内 dispatch 未结算、租约仍被占用、`op=result` 未返回，清理孙进程后才解除。

## 自动化回归

`tests/gate.test.mjs` 新增：

- `escaped grandchild holding stdout does not keep the gate, its lease, or unrelated leases held`：300ms 超时 + 逃逸孙进程持 stdout 时返回（孙进程仍存活）、本 worktree 租约释放并可再派任务；同时另一个 worktree 的 background runner 租约保持 busy，确认不误释放其他任务租约。
- `normal completion and default gate timeout still wait for stdout close and release the lease`：默认超时配置下正常完成仍等待 stdout 管道关闭再返回 `passed`，随后租约释放可继续派发。

全量检查（worktree 临时软链复用主工作树 `node_modules`，执行后已清理）：

```sh
npm run check
# > tsc -p tsconfig.json（通过）
# > node --test tests/*.test.mjs
# tests 78 / pass 78 / fail 0
```

修复要点：`runCommandBoundary` 正常完成仍由 `close` 结算；超时/取消时若进程已退出直接结算，否则终止进程树并在 `exit` 或 SIGKILL 宽限边界结算，同时销毁 stdout/stderr 管道以与孙进程占用的管道解耦。gate 结算后 `ensureRunnerGate` 仅释放该 runner 自己的 lease。
