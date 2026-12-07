# fix: 修复关闭终端状态机竞态与反馈可见性缺陷

> 本文件归档 `fix/frontend-bugfixes` → `main` 的前端修复说明。
> **2026-11-10：已合并到 `main`（`38a1051`，与 Rust 修复的合并点为 `6a2c7d8`）。**
> Rust 后端修复见 [RUST_FIX_REPORT.md](RUST_FIX_REPORT.md)，原始问题草稿见 [rust-issues/](rust-issues/)。

---

## 概述

对 v0.2.1 做一次整体 bug 排查后修复的 7 个前端缺陷。本次排查覆盖：项目自带检查
（tsc / vitest / eslint / prettier）、前端 98 个源文件与 Rust 后端 78 个源文件的全量通读、
前后端事件名与 DTO 契约逐项核对。

Rust 侧发现的问题（1 高危 + 4 中危 + 4 低危）**未包含在本 PR 内**，
原始 issue 草稿保存在 `rust-issues/`，后续已单独修复并合并。

## 修复清单

### 1. 关闭临时终端与后端状态机不匹配（`src/app/useSessionRegistry.ts`）

v0.2.1 的"关闭"按钮流程是"读状态 → 非 stopped/exited 就调 `stop_session` → 再
`remove_session`"，但后端状态机（`session/state.rs` §5 转移表）只允许
`Running → Stopping` 这一条停止路径。造成两个问题：

- **竞态误报**：读到 `running` 后、stop 落地前终端自行退出（用户输入 `exit` 后立刻点关闭），
  stop 被状态机拒绝，关闭失败报错，用户必须再点一次。
- **Error 状态死路**：stop 失败进入 `error` 状态的终端，点关闭永远先触发一个必然被拒的
  stop；而后端 `session::core::removable` 允许无 run 的 Error 会话直接移除。

修复：只在 `running` 时调用 stop；stop 被拒时重读状态，若会话已自行结束（settled）
则继续移除；其余状态交给后端 `removable` 门禁裁决，透传其有指导意义的拒绝信息
（如 "restart it and end it cleanly before removing it"）。

### 2. 旧错误压制所有后续成功提示（`src/app/App.tsx` + `useSessionRegistry.ts`）

状态栏的 `statusNotice = registry.error ?? (loading ? "正在同步会话…" : notice)`，
而 `registry.error` 只在会话状态事件真正改变内容时才清除——一条被拒绝的命令
（不产生事件）会让错误文本一直挂着，此后复制路径、保存成功、日志操作等一切
`setNotice` 反馈全部不可见。

修复：hook 在报告错误时同时暴露 `errorAt` 时间戳；App 为通知维护 `noticeAt`，
状态栏按发生时间新近度合成——新的通知压过旧错误，通知过期（`NOTICE_TIMEOUT_MS`）
后错误恢复显示。平局归错误（也覆盖"从未有过通知"的情形）。

### 3. 终端 resize 被拒后永不重试（`src/state/terminal-attach.ts`）

`resize` 在发起调用**之前**就把尺寸记入 `reported`，去重检查从此吞掉相同尺寸的
再次上报——后端拒绝过的尺寸（超过 `MAX_DIMENSION`、会话已移除）永远收不到重试，
随后启动的 PTY 会以错误几何尺寸创建。原注释与代码行为恰好相反（写明了不该提前记录）。

修复：`reported` 移到 `backend.resize` 的成功分支里记录。配套更新
`terminal-attach.test.ts`（在两次观察之间等待后端应答的微任务）。

### 4. 保存进行中的对话框可被关闭，失败反馈丢失（两个对话框）

"添加应用"与"保存启动配置"的保存结果（尤其是后端拒绝信息）只存在于对话框组件的
state 里；保存进行中按 Esc、点"取消"或右上角"×"卸载组件后，失败反馈被静默丢弃——
与表单自己声明的 story 31（保存失败有明确反馈）相悖。

修复：保存进行中（`submitting === true`）禁用全部三个关闭路径。

### 5. 结束占用进程：传输层失败与核对后拒绝不可区分（`src/state/confirm-end.ts`）

后端对 `confirm_end_occupant` 的业务性拒绝走 `ended: false + message` 载荷，没问题；
但 `invoke` 层的失败（后端不可用、IPC 异常）也落入 `catch`，被替换成固定文案
"没有结束。这次没有结束进程。"——用户无法区分"核对后安全保留"与"请求根本没执行"。

修复：catch 分支返回 `没有结束。这次请求没有送达后台：{原因}`。

### 6. `ListenerRowDto` 缺少后端一直发送的 `createdAt` 字段（`src/types/listen.ts`）

"结束此进程"功能依赖 `createdAtFrom(row)` 动态读取这个字段，但 TS 接口与运行时守卫
都没有声明它——后端改名或漏发时，所有"结束此进程"按钮会静默消失，没有任何报错。
Rust 侧 `ipc/listen.rs` 的 `created_at: Option<String>`（无 `skip_serializing_if`）
保证字段总是存在。

修复：接口补 `createdAt: string | null`，守卫补对应校验；三个测试夹具工厂同步补齐。

### 7. 端口页 `justChecked` 恒为真（`src/components/ports/usePortList.ts`）

`checkCaption(state, now)` 的契约是"`justChecked` 仅当这次检查发生在近几秒内"，
但调用点把 `now` 传成了 `state.checkedAtMs ?? 0`（被检查时刻本身），`age` 恒为 0。
当前唯一消费点只取 `.text`，尚无可见错误，但字段语义已失效，任何后续消费方
都会拿到错误数据。

修复：改传宿主时钟（App 已有的 5 秒 tick 作为 `nowMs` 参数传入），同时满足
react-hooks/purity 对 render 期间不得调用 `Date.now()` 的要求。

## 测试

- `npm run check`（tsc --noEmit）✅
- `npm test` — 32 个文件 / 356 项测试全部通过（含按新语义更新的
  `terminal-attach.test.ts`，及 5 处补齐 `createdAt` 的 DTO 夹具）✅
- `npm run lint` ✅ · `npm run format:check` ✅
- Rust 侧未改动，`cargo` 套件不受影响。

## 提交信息

```
38a1051 fix: 修复关闭终端状态机竞态与反馈可见性缺陷
15 files changed, 212 insertions(+), 76 deletions(-)
```

## 风险与回滚

- 全部改动限于前端 TS/TSX 与其测试，不触碰 Rust、不改变 IPC 契约、不改变持久化格式。
- 行为变化点：Error 状态临时终端现在可被"关闭"按钮移除（此前是必然失败）；
  状态栏在错误后产生的通知现在可见。两者均向"后端既有语义"对齐，而非引入新语义。
- 单一 commit，可整体 revert。

## 后续（不在本 PR 内）

- Rust 后端 9 个问题已单独修复，见 `RUST_FIX_REPORT.md` 与分支
  `fix/rust-backend-issues`。
- 其中"停止失败后 `Error → Stopping` 不在状态机表"（M-3）是规范级决策；
  实现已同步更新 `docs/MVP_IMPLEMENTATION_SPEC.md` §5 与
  `SPEC_ALLOWS` 测试。
