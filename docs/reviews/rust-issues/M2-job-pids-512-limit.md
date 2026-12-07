---
title: "Job::pids() 超过 512 个进程时直接报错（注释声称截断），大进程树的强制停止流程中断"
labels: bug, 中危, rust, process
---

## 问题

`process/tree.rs:38` 固定 `MAX_TREE_PROCESSES = 512`，`pids()`（`:183-210`）用
`1 + 512` 个 `usize` 的缓冲区查询 `JobObjectBasicProcessIdList`——恰好容纳 512 个
pid。进程树超过 512 时 `QueryInformationJobObject` 返回失败（`ERROR_MORE_DATA`），
`pids()` 返回 `Err`——**不是**函数文档注释所说的 "a larger tree is truncated"。

连锁后果（全部因一个查询失败而中断）：

- `ManagedProcess::force_stop`（`process/mod.rs:859`）第一行
  `let remaining = self.tree_pids()?;`——**还没来得及 `TerminateJobObject` 就直接
  报错返回**；
- `confirm_tree_gone`（`process/mod.rs:906` / `pty/mod.rs:517`）轮询循环里的
  `tree_pids()?` 立即把错误向上传播；
- 结果：超过 512 进程的会话（重型 Electron / 浏览器内核类负载）永远无法被确认
  结束，会话卡在 `Error`-with-run 状态——而此时 `TerminateJobObject` 可能已经
  发出，进程实际上已被杀。

## 复现步骤

1. 启动一个会派生 512+ 子进程的应用（如多进程渲染器开大量标签页）；
2. 对该会话执行停止/强制停止；
3. 观察会话进入 `Error` 且提示无法确认进程树结束，而任务管理器里进程已消失。

## 期望行为

任意规模的进程树都能完成停止并确认结束；查询缓冲不足时按需扩容重试，
而不是把一次可恢复的缓冲不足当成致命错误。

## 修复建议

`pids()` 中查询失败时检查 `GetLastError()`：若为 `ERROR_MORE_DATA (234)`
（兼容起见 `ERROR_INSUFFICIENT_BUFFER (122)` 亦可接受），用 `ReturnLength`
指示的字节数换算所需条目数、扩容缓冲后重试；设置一个合理上限（如 65536 条）
防止异常对象无限膨胀。同时把 `:181-182` 的文档注释改为与实际行为一致
（"超过上限报错"或"扩容重试"）。

## 相关代码

- `process/tree.rs:38`（`MAX_TREE_PROCESSES`）、`tree.rs:183-210`（`pids()`）
- 下游：`process/mod.rs:859,906`、`pty/mod.rs:517`
