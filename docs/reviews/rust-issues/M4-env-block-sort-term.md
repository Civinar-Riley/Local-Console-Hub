---
title: "ConPTY 环境块未按文档排序，TERM 过滤大小写敏感可产生重复变量"
labels: bug, 中危, rust, pty
---

## 问题

`pty/win.rs:510-525` 的 `environment_block()` 把 `std::env::vars_os()` 的迭代顺序
原样写入 `CreateProcessW` 的环境块，存在两个偏差：

1. **未排序**：`CreateProcessW` 文档建议环境块"按变量名大小写不敏感字母序排序"
   （*variable names... sorted alphabetically by case-insensitive comparison*）。
   未排序不影响 `CreateProcessW` 本身，但会影响某些按序处理/合并环境的程序——
   `cmd.exe` 的 `set` 展示、部分 CRT 与工具的环境合并逻辑。
2. **TERM 过滤大小写敏感**：过滤用 `key.as_os_str() == OsStr::new("TERM")` 精确
   比较。Windows 环境变量名大小写不敏感：若 Hub 进程环境里存在 `term` 或
   `Term`（例如由启动 Hub 的终端或脚本注入），它会与函数末尾注入的
   `TERM=xterm-256color` **同时出现在同一个环境块里**，形成仅大小写不同的重复
   变量。子进程读到哪一个取决于实现——`GetEnvironmentVariable` 返回顺序不保证，
   部分程序会取到 `term=xxx` 而非注入的 `TERM=xterm-256color`，终端类型探测
   （vim/less 等的 terminfo 选择）随之出错。

## 复现步骤

1. 在一个 `term=dumb`（或其他值）的环境里启动 Hub；
2. 新建 PowerShell，运行 `Get-ChildItem Env: | Where-Object Name -like '*term*'`；
3. 观察到 `term` 与 `TERM` 两个变量并存。

## 期望行为

子进程环境里只有一个 `TERM`（大小写任意），值为 `xterm-256color`；环境块有序。

## 修复建议

收集 `(key, value)` 对后：以大小写不敏感比较过滤 `TERM` 族变量
（`key.encode_wide()` 转小写后比较，或先收集为 `String` 用 `eq_ignore_ascii_case`），
再按 `key.to_uppercase()` 排序写入。

## 相关代码

- `pty/win.rs:510-525`（`environment_block`）
- 参考：[CreateProcessW — lpEnvironment](https://learn.microsoft.com/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw)
