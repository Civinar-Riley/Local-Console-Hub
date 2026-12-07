---
title: "confirm_end_occupant 不保护\"正在启动中\"的受管会话进程，启动窗口期可能误杀"
labels: bug, 低危, rust, 安全边界
---

## 问题

`confirm_end_occupant` 的安全承诺是"绝不结束受管会话的进程"：
`ipc/confirm_end.rs:68-88` 的 `occupies_managed_session` 基于
`SessionCore::listening_processes` 建立保护名单。但
`session/core.rs:1067-1093` 的 `listening_processes` 跳过一切
`status != Running` 的会话：

```rust
if state.runtime.status != SessionStatus::Running {
    continue;
}
```

而 `start()` 的时序是：锁内置 `Starting` 并发布 → spawn → 置 `Running`。
在这个窗口里，`state.run` 已经存在（进程已创建、端口可能已开始监听），
但该会话**不在保护名单里**。

若用户恰好在此窗口内执行"查看端口占用 → 确认结束"，占用进程正是刚被
启动的受管会话进程时，不会被 `occupies_managed_session` 拦下，受管会话树
会从会话外被杀掉。窗口很小，但该命令的安全承诺是绝对的，保护名单的覆盖
不应有生命周期窗口。

## 复现步骤

1. 配置一个启动慢（端口监听晚）的受管服务；
2. 在它 `Starting` 期间打开端口页并刷新，找到该服务进程占用的端口；
3. 确认结束该"外部进程"——保护检查不拦截。

## 期望行为

任何属于受管会话（`state.run` 存在，或已关联实例）的进程，无论处于
`Starting` 还是 `Running`，都不出现在可确认结束的名单里。

## 修复建议

`listening_processes` 的跳过条件从"非 Running"改为"无 run 可持有"：

```rust
// 原：if state.runtime.status != SessionStatus::Running { continue; }
if state.adopted.is_none() && state.run.is_none() {
    continue;
}
```

（`adopted` 分支维持现状：已关联实例始终在 `Running`，行为不变。）

## 相关代码

- `session/core.rs:1067-1093`（`listening_processes`）
- `ipc/confirm_end.rs:68-88`（`occupies_managed_session`）
- `session/core.rs`（`start` 的 Starting → Running 时序）
