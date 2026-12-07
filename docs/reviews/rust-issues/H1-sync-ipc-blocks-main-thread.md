---
title: "生命周期 IPC 命令同步执行在主线程，停止不配合的进程会冻结 UI/托盘最长 20 秒"
labels: bug, 高危, rust, ipc
---

## 问题

Tauri 2 中不带 `async` 的命令在**主线程**（WebView/窗口事件循环线程）上执行。
本项目的 IPC 命令除 `ipc/discovery.rs` 两个外全部是同步 `fn`，而其中一批调用的
Session Core 操作是长阻塞的：

| 命令 | 阻塞来源 | 最坏耗时 |
|------|----------|----------|
| `stop_session` / `force_stop_session` / `restart_session` | `stop_with_timeout` → 优雅等待 5s → 强杀后 `confirm_tree_gone` 再等 5s | ~15s |
| 终端停止路径 | `Pty::kill` → `KILL_TIMEOUT = 10s` + `TREE_GONE_TIMEOUT = 10s`（`pty/mod.rs:104,110`） | ~20s |
| `activate_session` / `resolve_session_open` | `stand_forward` 对刚启动的窗口应用等待 `WINDOW_WAIT = 5s`（`process/independent.rs:55`） | ~5s |
| `session_resources` | 主线程上 `std::thread::sleep(SAMPLE_GAP)` 睡 200ms（`resources/mod.rs:35,262`） | 200ms/次 |
| `confirm_end_occupant` / `list_listeners` / `port_occupancy` / `cleanup_logs` 等 | 进程结束等待 / TCP 表枚举 / 文件删除 | 秒级 |

阻塞期间窗口无法重绘——连"正在停止…"这样的状态事件都无法渲染（`emit` 之后也要
派发到主线程），托盘菜单操作同样被卡住。

**佐证（项目自身已意识到这类操作会阻塞）**：`tray/mod.rs:265-277` 的 `on_worker`
注释明确写着 "everything below it blocks… Blocking the event loop for that would
freeze the tray that produced the click"，并因此把托盘动作放到独立线程——但同一批
操作经 IPC 走的却是主线程。

## 复现步骤

1. 添加一个不响应 `WM_CLOSE` 的服务（如某些 Java 进程）并启动；
2. 在主窗口点击"停止"；
3. 观察窗口与托盘：整体冻结，直到停止等待结束；终端路径最长约 20 秒。

## 期望行为

等待进程退出期间，UI 与托盘保持可交互，状态徽章实时变为"正在停止"。

## 修复建议

给所有可能阻塞的命令加 `#[tauri::command(async)]`（Tauri 2 文档明确：不带
`async` 的命令默认在主线程执行，除非标注 `(async)`），或改为 `async fn` +
`spawn_blocking`。只保留纯内存读的命令为同步：
`list_session_configs` / `list_sessions` / `get_session` / `get_config_report`。

前端 `invoke` 调用方式无需任何改动（`useSessionRegistry` 本就把这些命令当
Promise 用）。修复后建议手工验收：停止一个不响应关闭的服务，确认 UI 不冻结。

## 相关代码

- `ipc/session.rs:477-509`（start/stop/force_stop/restart）
- `ipc/session.rs:224-229`（activate_session）
- `ipc/resources.rs:52-54`、`ipc/listen.rs:65,163`、`ipc/confirm_end.rs:36`、`ipc/logs.rs:54,121,133`
- 参考：[Tauri 2 — Calling Rust from the Frontend](https://tauri.app/develop/calling-rust/)
