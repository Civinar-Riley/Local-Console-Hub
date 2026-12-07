# fix(rust): 修复后端阻塞 IPC、进程树查询与 Error 恢复路径

> 本文件归档 `fix/rust-backend-issues` → `main` 的后端修复说明。
> 分支基于 v0.2.1（`3205bd7`），对应上游 issue #122–#130。
> **2026-11-10：已合并到 `main`（merge commit `6a2c7d8`）。**

---

## 概述

修复 Rust 后端 9 个问题：1 个高危（同步 IPC 命令阻塞 UI/托盘）、4 个中危、4 个低危。
全部改动限于 `src-tauri` 与 `docs/MVP_IMPLEMENTATION_SPEC.md` §5 的状态表，
不改变前端 `invoke` 调用方式、IPC 载荷形状或配置文件格式。

## 修复清单

### H-1（#122）阻塞的 IPC 命令移出主线程

Tauri 2 中不带 `async` 的命令在主线程执行；停止一个不配合的进程树时，
`stop_session` 会在 stop ladder 里等最长约 20 秒，期间窗口无法重绘、托盘无响应。

修复：给 26 个可能阻塞的命令加 `#[tauri::command(async)]`，让它们跑在 Tauri 的
异步运行时上（`ipc/mod.rs` 记录了判定规则）：

- `ipc/session.rs`：`create_temporary_terminal`、`add_application`、
  `recommend_display`、`save_terminal_config`、`activate_session`、
  `resolve_session_open`、`remove_session`、`start_session`、`stop_session`、
  `force_stop_session`、`restart_session`、`open_session_url`、
  `open_session_cwd`、`remove_application`
- `ipc/logs.rs`：全部 8 个命令（读盘、写日志、删除、ShellExecute）
- `ipc/listen.rs`：`list_listeners`、`port_occupancy`
- `ipc/confirm_end.rs`：`confirm_end_occupant`
- `ipc/resources.rs`：`session_resources`（原来在主线程 sleep 200ms）

保持同步的：`ping`、`take_launch_focus`、`get_config_report`、`list_sessions`、
`list_session_configs`、`get_session`，以及终端的 attach/write/resize——
终端输入必须按用户产生的顺序到达，不能并发派发。

### M-1（#123）PTY 参数引号补全 MSVCRT 反斜杠规则

`pty/win.rs` 的 `quote_argument` 原来只做「加引号 + 把 `"` 写成 `\"`」，
带空格且以 `\` 结尾的路径会吞掉闭合引号。现在按 MSVCRT 规则实现：

- `"` 前连续 n 个 `\` → 2n+1 个；
- 参数结尾连续 n 个 `\` → 2n 个再接闭合引号。

新增 8 个用例，覆盖 `D:\My Dir\`、`D:\My Dir\"`、空参数与普通尾反斜杠。

### M-2（#124）`Job::pids()` 大进程树不再直接失败

`process/tree.rs` 原来固定 512 条的上限，超出时 `QueryInformationJobObject`
返回 `ERROR_MORE_DATA`，`pids()` 直接报错——而 stop ladder 正靠它确认进程树消失。

修复：首次查询 512 条；缓冲不足时读取头部的 `NumberOfAssignedProcesses`
（读不到就翻倍）扩容重试，上限 65,536 条。容量增长抽成
`next_tree_capacity`，并有 3 个单元测试覆盖扩容、翻倍与封顶。

### M-3（#125）停止失败后不再永久卡在 `Error`

`Error -> Stopping` 加入状态表（`session/state.rs`、spec §5 同步更新），
停止失败、仍持有进程树的会话可以再次停止或强制结束。配套调整：

- `restart` 对 `Error` 且仍有活动 run 的会话先执行 stop barrier，再启动替换
  run；不再让 `start` 在锁内析构旧 handle 并顺带杀掉旧树。
- `start` 对 `Error` 且仍持有**活动** run 的会话明确拒绝，提示先停止/强制结束；
  崩溃留下的死 handle 不影响正常启动。
- `remove_session` 的 `Error` 拒绝文案从「先重启再正常结束」改为
  「先停止或强制结束」。

### M-4（#126）ConPTY 环境块排序与 `TERM` 大小写

`pty/win.rs` 的 `environment_block` 现在：

- 以大小写不敏感比较替换继承的 `term`/`Term`/`TERM`，子进程里只有一个 `TERM`；
- 按变量名大小写不敏感排序后写入，符合 `CreateProcessW` 文档建议。

环境块构造抽成 `environment_block_from`，测试覆盖去重与排序。

### L-1（#127）启动失败清除 `started_at`

`start` 的失败分支补 `state.runtime.started_at = None`，`Error` 不再展示上一轮
运行的开始时间。新增回归测试。

### L-2（#128）`remove_session` 的析构顺序显式化

原来的局部 `state` Arc 已让 `SessionState` 活过注册表锁，但
`sessions.remove(...)` 的临时 Arc 在锁内析构，且顺序依赖作用域。
现在先 `drop(sessions)`，再依次析构 `removed`、`state`，把「进程句柄的析构
永远不在锁内」写成代码本身，而不是依赖变量声明顺序。

### L-3（#129）端口归属与确认结束按「活动进程」判定

`listening_processes` 的过滤从 `status == Running` 改为 run 的实际存活状态：
自身进程仍活着，或 job 树非空（shell 退出但子进程仍在也算）。由此：

- `Starting`/`Stopping`/`Error` 但仍持有活动 run 的会话进入归属与保护名单；
- 已结束会话留下的死 handle 被排除，不会因 pid 复用误认他人进程；
- `confirm_end_occupant` 的保护名单不会再漏掉「停止失败、树还活着」的会话。

新增 `Error` 仍持有活动 run 时仍被列出的测试，并更新原有
`listening_processes_follow_a_live_run_only`。

### L-4（#130）配置落盘在 rename 前 `sync_all`

`config/save.rs` 的 `write_atomically` 改为
`File::create` → `BufWriter::write_all` → `flush` → `sync_all` → `rename`。
rename 前请求系统同步临时文件内容，降低掉电导致配置内容损坏的风险。

## 测试

- `cargo fmt --all -- --check` ✅
- `cargo xwin check --target x86_64-pc-windows-msvc --all-targets` ✅
- `cargo xwin clippy --target x86_64-pc-windows-msvc --all-targets -- -D warnings` ✅
- 单元测试在 Wine 下运行（Windows GNU 目标）：

| 范围 | 结果 |
|------|------|
| `pty::win::tests`（引号 + 环境块） | 2 passed |
| `process::tree::tests`（缓冲扩容） | 3 passed |
| `session::state::tests`（转移表） | 3 passed |
| `config::save::tests` | 18 passed |
| 本次新增的 5 个 session core 用例 | 5 passed |
| `listening_processes_follow_a_live_run_only` | 1 passed |
| 停止/重启/Job/确认结束的既有 process 用例 | 7 passed |
| removable/remove_session 用例 | 2 passed |

整套 `session::core::tests` 未能在 Wine 下跑完：ConPTY 终端用例会挂起，
端口归属用例依赖的 TCP owner 表在 Wine 里为空。与本次改动相关的用例已逐个运行。

## 行为变化

- `Error` 且仍有活动 run 的会话：停止/强制结束后端改为接受；`start` 被拒绝并
  给出提示；`restart` 会先结束旧 run。前端页面在 `Error` 下提供的是「重启」，
  现有按钮即可走通恢复路径。
- 端口页与 `confirm_end_occupant` 现在把 `Starting`/`Stopping`/`Error` 中仍存活的
  run 计入归属，已结束会话的死 handle 不再计入。

## 风险与回滚

- 单一 commit，整体 revert 即可回到 v0.2.1 的后端行为。
- 异步命令并发执行：Session Core 的锁与状态机本来就串行化生命周期操作；
  终端 write/resize 特意保持同步以维持输入顺序。
- 状态表变更是规范级改动，`docs/MVP_IMPLEMENTATION_SPEC.md` §5、
  `can_transition_to` 与 `SPEC_ALLOWS` 测试三处已同步。

## Limitations

- 验证环境是 Ubuntu + cargo-xwin 交叉检查 + Wine，不是真实 Windows 桌面：
  H-1 的「停止不配合的服务时窗口不冻结」需要手工验收；ConPTY 用例与
  真实 TCP owner 表相关的集成测试无法在此环境运行。
- M-2 的扩容逻辑由容量单元测试覆盖，没有实际创建 512+ 进程的 job 做端到端验证。
- `confirm_end_stops_only_the_verified_tree` 在 Wine 下首次运行出现过一次进程时序
  失败，重跑通过；失败点在测试自己的 TCP 表轮询，与本次改动无关。
