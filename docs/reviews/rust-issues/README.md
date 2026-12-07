# Rust 后端问题清单（issue 草稿）

> **已投递到上游**（2026-11-01，以 `Civinar-Riley` 身份）。下表记录实际 issue 编号；
> 本地草稿保留存档。原文链接：
>
> | 编号 | Issue | 标题 |
> |------|-------|------|
> | H-1 | [#122](https://github.com/q956085398-netizen/Local-Console-Hub/issues/122) | 【高危】生命周期 IPC 命令同步执行在主线程，停止不配合的进程会冻结 UI/托盘最长 20 秒 |
> | M-1 | [#123](https://github.com/q956085398-netizen/Local-Console-Hub/issues/123) | 【中危】PTY 命令行引号未实现 MSVCRT 反斜杠规则，尾部反斜杠路径会被解析成错误的 argv |
> | M-2 | [#124](https://github.com/q956085398-netizen/Local-Console-Hub/issues/124) | 【中危】Job::pids() 超过 512 个进程时直接报错（注释声称截断），大进程树的强制停止流程中断 |
> | M-3 | [#125](https://github.com/q956085398-netizen/Local-Console-Hub/issues/125) | 【中危】停止失败一次后 Error → Stopping 不在状态机表，停止/强制停止对该会话永久失效 |
> | M-4 | [#126](https://github.com/q956085398-netizen/Local-Console-Hub/issues/126) | 【中危】ConPTY 环境块未按文档排序，TERM 过滤大小写敏感可产生重复变量 |
> | L-1 | [#127](https://github.com/q956085398-netizen/Local-Console-Hub/issues/127) | 【低危】启动失败路径不清除 started_at，Error 状态会展示上一轮运行的开始时间 |
> | L-2 | [#128](https://github.com/q956085398-netizen/Local-Console-Hub/issues/128) | 【低危】remove_session 在注册表锁内析构 SessionState，Pty/ManagedProcess 的 Drop 可能阻塞所有会话操作 |
> | L-3 | [#129](https://github.com/q956085398-netizen/Local-Console-Hub/issues/129) | 【低危】confirm_end_occupant 不保护「正在启动中」的受管会话进程，启动窗口期可能误杀 |
> | L-4 | [#130](https://github.com/q956085398-netizen/Local-Console-Hub/issues/130) | 【低危】write_atomically 落盘没有 fsync，掉电时 config.yaml 可能留下空/截断 config.yaml |
>
> 注：投递时上游未授予 label 权限，严重度以标题前缀呈现；本目录保留历史问题草稿，
> 审查基线为 v0.2.1（commit 3205bd7）。当前修复行为与验证范围以修复报告为准。

**2026-11-10：以上 9 项已修复并合并到本 fork 的 `main`（merge commit `6a2c7d8`），验证记录见
[修复报告](../RUST_FIX_REPORT.md)。** #128 的原始描述经复核只有部分成立（局部 Arc 已让
`SessionState` 活过注册表锁），修复把析构顺序显式化，不再依赖作用域。#129 的修复
覆盖仍持有活动 run 的会话保护；原稿所述 Starting 窗口未获基线代码支持。

审查基线：v0.2.1（commit 3205bd7），`src-tauri/src` 全部 78 个源文件。
标注【已核实】的条目经过人工逐行确认；行号以 v0.2.1 为准。

| 编号 | 严重度 | 标题 | 文件 | 状态 |
|------|--------|------|------|------|
| H-1 | 🔴 高危 | 同步 IPC 命令在主线程执行，阻塞 UI 最长 20 秒 | `H1-sync-ipc-blocks-main-thread.md` | 已修复 |
| M-1 | 🟠 中危 | `quote_argument` 不处理引号前反斜杠，尾部反斜杠路径破坏命令行 | `M1-quote-argument-backslash.md` | 已修复 |
| M-2 | 🟠 中危 | `Job::pids()` 超 512 进程直接报错，强制停止流程中断 | `M2-job-pids-512-limit.md` | 已修复 |
| M-3 | 🟠 中危 | 停止失败一次后 `Error → Stopping` 不在状态机表，停止/强停永久失效 | `M3-error-stopping-transition.md` | 已修复（spec §5 同步） |
| M-4 | 🟠 中危 | ConPTY 环境块未排序，`TERM` 过滤大小写敏感 | `M4-env-block-sort-term.md` | 已修复 |
| L-1 | 🟡 低危 | 启动失败路径不清除 `started_at`，Error 态展示旧时间戳 | `L1-started-at-not-cleared.md` | 已修复 |
| L-2 | 🟡 低危 | `remove_session` 在注册表锁内析构 `SessionState`，可能阻塞所有会话 | `L2-drop-under-registry-lock.md` | 已修复 |
| L-3 | 🟡 低危 | `confirm_end_occupant` 不保护"正在启动中"的受管会话 | `L3-confirm-end-starting-window.md` | 已修复 |
| L-4 | 🟡 低危 | `write_atomically` 落盘无 fsync，掉电可留下空/截断 config.yaml | `L4-atomic-write-fsync.md` | 已修复 |

## 说明

- **另有一个已排查、不建议报 issue 的项**：`remove_application` 在双锁内做配置文件 I/O
  （`session/core.rs:2491-2527`）——这是有注释声明的设计决定
  （"a concurrent start cannot claim this entry while its saved configuration is being
  removed"），改动它属于设计讨论而非缺陷修复。
- **M-3 涉及规范**：spec §5 的状态转移表是显式列出的（`session/state.rs` 的
  `SPEC_ALLOWS` 测试按表断言）。修复它需要同步更新规范文档与测试，建议先与上游
  确认方向（放行 `(Error, Stopping)`，还是在 `end_run` 对 Error-with-run 特殊处理）。
- 前端侧对这些问题的缓解已在 `fix/frontend-bugfixes` 分支落地
  （见 [前端修复报告](../PR_FIX_REPORT.md)）：关闭终端不再对 Error 状态调用必然被拒的 stop，
  后端指导信息可透传。
