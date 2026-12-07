---
title: "启动失败路径不清除 started_at，Error 状态会展示上一轮运行的开始时间"
labels: bug, 低危, rust, session
---

## 问题

`session/core.rs:1441-1461`（`start` 的 `Err(message)` 失败分支）把
`status / pid / run_id / pty_attached / health` 全部复位，也清了
`run / record / log / log_problem`，但**漏了 `runtime.started_at`**。

会话从此显示 `Error` + 无 pid + 一个**上一轮成功运行**的开始时间。任何据此
计算运行时长（uptime）的展示都会得到错误读数；详情页的时间戳也与"这次
失败的启动"对不上。

## 复现步骤

1. 启动一个会话，运行一段时间后正常停止（`started_at` 记录了那一轮）；
2. 把启动命令改成无效值（指向不存在的程序），再次启动；
3. 启动失败，会话进入 `Error`：pid 为空，但 `started_at` 仍是上一轮的时间。

## 期望行为

启动失败后 `started_at` 与 `pid` 一样为空——没有运行就没有开始时间。

## 修复建议

失败分支加一行：

```rust
state.runtime.started_at = None;
```

与同分支已有的 `state.runtime.pid = None;` 并列。

## 相关代码

- `session/core.rs:1441-1461`（`Err(message)` 分支）
