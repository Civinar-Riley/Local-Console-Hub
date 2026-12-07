---
title: "remove_session 在注册表锁内析构 SessionState，Pty/ManagedProcess 的 Drop 可能阻塞所有会话操作"
labels: bug, 低危, rust, session, 锁纪律
---

## 问题

`session/core.rs:2436-2487`（`remove_session`）中：

- `sessions.remove(session_id)` 返回的 `Option<Arc<SessionState>>` 是临时值，
  在**该语句结束时立即析构**——而此时 `sessions`（注册表锁 guard）还活着；
- 局部克隆的 `state` Arc 声明在锁 guard 之后，按逆序析构也在 guard 之前。

若被移除的 `SessionState` 持有该会话进程资源的**最后一个引用**且进程树尚未
清空，`Drop for Pty`（最坏 ~20s，`pty/mod.rs:539-549`）或
`Drop for ManagedProcess`（最坏 ~10s，`process/mod.rs:921-929`）会在
**注册表锁内**执行——期间所有其它会话的 start/stop/list 全部冻结。

常见路径下树已空、kill 是快速空操作，所以平时无感；与"树查询瞬时失败但状态
仍是 stopped/exited"的窗口（如 M-2 的缓冲问题、`pids()` 的一次性查询失败）叠加
时可能触发。

## 说明

`remove_application`（`session/core.rs:2491-2527`）在双锁内做配置文件 I/O 是
**有注释声明的设计决定**（"Persist removal while holding both locks: a concurrent
start cannot claim this entry while its saved configuration is being removed"），
不在本 issue 范围内。本 issue 只针对 `remove_session` 中**没有注释支撑**的
意外析构位置。

## 复现步骤

难以稳定复现（依赖析构时机与树状态）。代码路径审查可确认：
`remove_session` 的 `sessions.remove(...)` 语句析构临时值时注册表锁在持。

## 期望行为

进程资源的析构（可能秒级阻塞）永远不发生在任何锁内。

## 修复建议

把析构显式挪到锁外：

```rust
let removed = sessions.remove(session_id);
drop(sessions);
drop(removed);
self.publish_removed(session_id);
```

（局部 `state` Arc 若在检查后仍存活，同样在 `drop(sessions)` 之后显式 `drop`。）

## 相关代码

- `session/core.rs:2436-2487`（`remove_session`）
- 析构阻塞源：`pty/mod.rs:539-549`、`process/mod.rs:921-929`
