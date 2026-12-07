---
title: "停止失败一次后 Error → Stopping 不在状态机表，停止/强制停止对该会话永久失效"
labels: bug, 中危, rust, 状态机, 需要规范决策
---

## 问题

两条路径会把会话留在 **`Error` 且 `run` 仍持有** 的状态：

1. `end_run` 中 `run.stop()` 失败（进程树未确认消失）——
   `session/core.rs:2191-2204` 的 `Err` 分支只置 `status = Error`，`close_run`
   （会清 pid、健康读数等）只在 `Ok` 分支调用，`state.run` 保留；
2. `watch_run` 中 `settle_tree` 失败或进程非零退出——
   `session/core.rs:3692-3730`，`close_run` 刻意保留 `state.run`
   （`session/core.rs:3415-3435` 的注释解释了这是为了保留对进程树的归属）。

此后用户再点"停止"或"强制结束"，`end_run`（`session/core.rs:2136-2143`）要求
`from.can_transition_to(Stopping)`，而 `(Error, Stopping)` 不在 spec §5 的转移表里
（`session/state.rs:60-82`）→ 永远返回 `invalid_transition`。

**矛盾点**：强制结束动作存在的目的正是收拾"不肯退出的进程树"，但它对
"树还没确认消失"（Error-with-run）的状态恰恰失效。当前唯一出路是"重启"
（`Error → Starting` 合法）。`removable()` 的拒绝文案
（`session/core.rs:2465-2468`，"restart it and end it cleanly before removing it"）
已经承认了这个陷阱，但把它留给了用户去发现。

## 复现步骤

1. 启动一个含有不肯退出的子进程的会话；
2. 点"停止"，等待优雅超时 + 强杀 + 确认超时全部失败（或 stop 期间树查询瞬时失败）；
3. 会话进入 `Error`，进程树实际还活着；
4. 再点"停止"或"强制结束"——均被拒绝，状态永远停在 `Error`。

## 期望行为

对一个仍持有进程树的 `Error` 会话，强制结束应当可用，允许跳过优雅等待直接
结束进程树；或至少提供一条不依赖"重启先拉起新进程"的恢复路径。

## 修复建议（需要规范决策）

spec §5 的转移表是显式列出的，`session/state.rs` 的 `SPEC_ALLOWS` 测试按表
逐对断言，因此这不是一处机械修复，需要三处同步：

- `docs/MVP_IMPLEMENTATION_SPEC.md` §5 转移表加入 `(Error, Stopping)`（或说明
  `end_run` 对 Error-with-run 的特殊放行）；
- `session/state.rs` 的 `can_transition_to` 与 `SPEC_ALLOWS` 测试同步；
- `end_run` 对该路径复用既有的停止梯子（优雅等待 → 强杀 → 确认树消失）。

替代方案（不改转移表）：在 `end_run` 入口对 `Error` 且 `state.run.is_some()` 的
会话放行，绕过 `can_transition_to` 检查但保留其余逻辑——改动面更小，但把例外
藏在了函数里，不如显式进表诚实。

## 相关代码

- `session/state.rs:60-82`（`can_transition_to` 转移表）、`state.rs` 测试（`SPEC_ALLOWS`）
- `session/core.rs:2136-2143`（`end_run` 的转移检查）、`:2191-2204`（Err 分支）
- `session/core.rs:2436-2487`（`remove_session` 对 Error 态的文案）
