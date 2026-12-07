---
title: "PTY 命令行引号未实现 MSVCRT 反斜杠规则，尾部反斜杠路径会被解析成错误的 argv"
labels: bug, 中危, rust, pty
---

## 问题

`pty/win.rs:542-560` 的 `quote_argument` 只做了"含空格/引号就整体加引号 + 把 `"`
替换成 `\"`"，没有实现 MSVCRT 引号规则中"引号前连续 n 个反斜杠要翻倍成 2n 个"。

对参数 `D:\My Dir\`（尾部反斜杠 + 内部空格——Windows 目录参数的常见形状），
输出为 `"D:\My Dir\"`：命令行解析器把 `\"` 读作**字面引号**，闭合引号被吞掉，
参数变成 `D:\My Dir"` 且整条命令行的引号未闭合，启动参数损坏。

代码注释自称 "Full MSVCRT quoting rules are not implemented — the Hub's own
configuration is the argv source, not an arbitrary shell line"，但触发本例并不需要
"任意 shell 行"：普通用户配置里的带空格目录路径就能命中。

**不一致佐证**：进程层（`std::process::Command`）用标准库自己正确的引号实现，
只有 PTY 层是手写的——同一份配置两条启动路径行为不同。

## 复现步骤

1. 保存一个终端/应用配置，启动命令含带空格、以 `\` 结尾的路径参数，
   例如 `pwsh -WorkingDirectory "D:\My Dir\"`；
2. 以**内嵌终端**方式（走 PTY）启动；
3. 子进程收到的 argv 与配置不符。

## 期望行为

任意 `PathBuf` 形状的参数经 `quote_argument` 往返后，子进程 argv 与配置一致。

## 修复建议

实现标准 argv 引号算法：扫描参数，遇 `"` 时把其前连续 `\` 的数量翻倍后再接
`\"`；参数结尾的 `\` 连串同样翻倍后再接闭合引号。可对照
`std::process::windows` 标准库实现或 RMS 的 "Everyone quotes command line
arguments the wrong way" 规则逐例写测试：

- `hello` → `hello`
- `hello world` → `"hello world"`
- `say "hi"` → `"say \"hi\""`
- `D:\My Dir\` → `"D:\My Dir\\"`
- `D:\My Dir\"` → `"D:\My Dir\\\""`

## 相关代码

- `pty/win.rs:529-560`（`wide_command_line` / `quote_argument`）
- 调用方：`pty/win.rs:152`（ConPTY 子进程创建）
- 对照实现：`session/core.rs:3824`（`split_command` 拆分侧已经正确处理引号）
