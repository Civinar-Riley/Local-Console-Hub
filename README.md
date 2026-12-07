<div align="center">

# 🎛️ Local Console Hub

**面向 Windows 的本地应用、服务与交互终端统一控制台**

[![release](https://img.shields.io/github/v/release/Civinar-Riley/Local-Console-Hub?style=flat-square)](https://github.com/Civinar-Riley/Local-Console-Hub/releases)
![platform](https://img.shields.io/badge/platform-Windows%20x64-blue?style=flat-square)
[![license](https://img.shields.io/badge/license-undeclared-lightgrey?style=flat-square)](#-声明与授权)
![stack](https://img.shields.io/badge/stack-Tauri%202%20%C2%B7%20React%20%C2%B7%20Rust-orange?style=flat-square)
[![last commit](https://img.shields.io/github/last-commit/Civinar-Riley/Local-Console-Hub/main?style=flat-square)](https://github.com/Civinar-Riley/Local-Console-Hub/commits/main)
![installer](https://img.shields.io/badge/installer-setup.exe%20%C2%B7%20MSI-informational?style=flat-square)

[项目简介](#-项目简介) · [界面预览](#-界面预览) · [功能特性](#-功能特性) · [安装](#-安装) · [使用指南](#-使用指南) · [仓库结构](#-仓库结构) · [常见问题](#-常见问题) · [版本历史](#-版本历史) · [声明与授权](#-声明与授权) · [致谢](#-致谢)

</div>

---

## 📖 项目简介

> **项目来源**：本项目 fork 自 [q956085398-netizen/Local-Console-Hub](https://github.com/q956085398-netizen/Local-Console-Hub)。自 v0.3.0 起由本仓库接续维护并发布，上游工作完整保留在 git 历史中。

- **统一控制台**：把常用本地应用、服务与真实 PowerShell / CMD 终端放进一个窗口：保存启动入口、查看输出、启停受管进程。
- **进程树级管理**：启动、停止、重启只作用于所属进程树；识别已在 Hub 外运行的实例，按确认结果关联，避免盲目重复启动。
- **后台常驻**：关闭主窗口隐藏到托盘继续工作；单实例再次打开恢复已有窗口。
- **数据边界清晰**：配置与日志放在用户数据目录，与安装目录分离；普通交互终端默认不写磁盘日志，用户输入不持久化。

## 📷 界面预览

<div align="center">

<img src="./assets/ui/ui-v2-service.png" width="620" alt="受管服务会话与终端输出">

*受管服务会话：启停控制、关闭影响提示与真实终端输出（界面设计图）*

<img src="./assets/ui/ui-v2-terminal.png" width="620" alt="交互式 PowerShell 终端">

*交互式 PowerShell 终端：可交互输入，默认不落盘（界面设计图）*

</div>

## ✨ 功能特性

### 主界面 · 会话与应用管理

| 特性 | 说明 |
| :--- | :--- |
| 🔧 真实交互终端 | PowerShell / CMD 真实会话：输入、Ctrl+C 中断、调整尺寸，切换会话保留输出 |
| 🔧 应用启动配置 | 保存常用入口：选择目录、程序与日志文件，有限范围识别启动候选并预填 |
| 🔧 编辑已添加的应用 | 停止状态的应用可从会话标题栏进入编辑，保存只改写对应配置条目，会话 id 不变（v0.3.0） |
| 🔧 启动 / 停止 / 重启 | 受管停止只作用于所属进程树；停止等命令在后台执行，停止不响应的进程时窗口与托盘保持可响应（v0.3.0） |
| 🔧 外部实例识别 | 识别已在 Hub 外运行的应用，按确认结果关联或启动；Hub 外启动的 .bat 应用进入选择对话框由用户决定（v0.3.1） |
| 🔧 日志与运行历史 | 按需持久日志、关联应用自有日志与运行历史 |
| 🔧 端口页 | 配置端口的本机 TCP 可达性检查；列出本机监听与占用进程，确认后结束占用者，不会自动结束 |

### 托盘与窗口

| 特性 | 说明 |
| :--- | :--- |
| 🔧 托盘常驻 | 关闭主窗口隐藏到托盘继续工作；真正退出使用托盘菜单 |
| 🔧 单实例 | 再次打开恢复已有窗口；支持新建终端与打开已保存应用的快捷方式 |
| 🔧 临时终端 | 可保存为启动配置；已停止应用可从名单移除，应用文件和日志保留 |

## 📦 安装

**环境要求**

- Windows x64；缺少 WebView2 的机器在安装时会联网获取运行时
- 从源码构建另需：Node.js 22+、Rust stable（MSVC）、C++ 构建工具

**安装步骤**

1. 从 [GitHub Releases](https://github.com/Civinar-Riley/Local-Console-Hub/releases) 下载 `Local.Console.Hub_0.5.0_x64-setup.exe`（当前用户安装）或 `Local.Console.Hub_0.5.0_x64_en-US.msi`（所有用户安装，需要管理员权限）。两个包是同一版本，选一个即可。
2. 已装旧版先通过托盘菜单 **退出**，再安装；只关闭主窗口会继续在后台运行。
3. 建议先备份配置与日志目录（见配置一览）。
4. 安装后从开始菜单打开 **Local Console Hub**。

**配置一览**

| 项 | 位置 |
| :--- | :--- |
| 配置文件 | `%APPDATA%\LocalConsoleHub\config.yaml` |
| 日志与运行历史 | `%LOCALAPPDATA%\LocalConsoleHub\` |

> ⚠️ **安装包未签名**：首次运行 Windows SmartScreen 会提示「未知发布者」，请核对发布页校验文件。
> ⚠️ **界面语言**：安装向导为英文，应用主要界面为中文。
> ⚠️ **升级备份**：用户数据与安装目录分开，升级前建议备份上面两个目录。

**从源码运行与构建（开发者）**

Tauri 2 + React + TypeScript + Vite + Rust：

```powershell
npm ci
npm run tauri dev
npm run check
npm test
npm run lint
npm run format:check
npm run build
cargo fmt --all --check --manifest-path src-tauri/Cargo.toml
cargo clippy --all-targets --manifest-path src-tauri/Cargo.toml -- -D warnings
```

完整 Rust 测试含真实 Windows 子进程、ConPTY 与进程树控制，应在正常 Windows 用户环境运行：

```powershell
cd src-tauri
cargo test -- --test-threads=1
```

正式安装包：`npm run tauri -- build`，输出 MSI 和 NSIS。原生自动验收使用单独测试构建，见 [原生验收](docs/NATIVE_AUTOMATION_ACCEPTANCE.md)。

## 🚀 使用指南

| 场景 | 操作 |
| :--- | :--- |
| **首次上手** | 主界面默认没有会话：点左下 **新建 PowerShell**，输入 `Get-Date` 确认终端可用 |
| **保存常用应用** | 点 **添加应用**，选择应用目录与启动文件，确认命令和展示方式后保存，下次启动仍保留 |
| **修改已保存应用** | 先停止应用，从会话标题栏点 **编辑**，保存只改写该条配置 |
| **后台继续工作** | 关闭主窗口即隐藏到托盘；真正结束 Hub 使用托盘菜单 **退出** |
| **排查端口占用** | 打开端口页查看本机监听与占用进程，确认后结束占用者 |

详细操作见 [安装与使用教程](docs/USER_GUIDE.md)。

## 📁 仓库结构

```text
Local-Console-Hub/
├── src/                    # 前端：React + TypeScript + Vite
├── src-tauri/              # 后端：Rust（ConPTY、进程树控制、托盘）与 Tauri 配置
├── scripts/                # 开发与验收脚本
├── assets/
│   ├── brand/              # 品牌标识
│   └── ui/                 # UI 设计图（README 界面预览所用）
├── fixtures/               # 测试夹具
├── design/                 # 历史原型，当前界面以 assets/ui/ 与 UI_STYLE_GUIDE 为准
├── docs/                   # 产品、开发与验收文档；发布说明见 RELEASE_NOTES_*.md
│   └── reviews/            # 历史修复报告与问题草稿
├── .github/                # 仓库自动化配置
└── package.json 等         # 前端构建与工程配置
```

主要文档：

| 文档 | 内容 |
| :--- | :--- |
| [安装与使用教程](docs/USER_GUIDE.md) | 面向使用者的完整教程 |
| [产品规范](docs/PRODUCT_SPEC.md) | 产品定义与边界 |
| [路线图](docs/ROADMAP.md) / [尚未纳入的部分](docs/NEXT_VERSION.md) | 计划与未纳入范围 |
| [开发规范](docs/DEVELOPMENT.md) / [设计决策](docs/DECISIONS.md) | 工程约定与决策记录 |
| [验收记录](docs/VERIFICATION.md) / [发布与安装记录](docs/RELEASE.md) | 验收与发布过程 |
| [历史修复报告](docs/reviews/) | 已合并修复的报告与原始问题草稿 |

## ❓ 常见问题

**Q：首次运行提示「未知发布者」？**
A：安装包未签名，SmartScreen 的提示是预期行为。请从 GitHub Releases 下载，并核对发布页校验文件。

**Q：安装时为什么要联网？**
A：缺少 WebView2 的机器会在安装时联网获取运行时；已有 WebView2 的机器不需要。

**Q：配置和日志在哪里，怎么备份？**
A：配置在 `%APPDATA%\LocalConsoleHub\config.yaml`，日志与运行历史在 `%LOCALAPPDATA%\LocalConsoleHub\`。升级前建议备份这两个目录。

**Q：终端输入会被记录吗？**
A：普通交互终端默认不写磁盘日志，用户输入不持久化；只有按需开启的持久日志才落盘。

**Q：端口占用会被自动结束吗？**
A：不会。端口页列出本机监听与占用进程，需要确认后才结束占用者。

**Q：Hub 会接管所有 Windows 终端吗？**
A：不会。Hub 只管理自己创建或用户明确选择管理的会话，不全局接管 Windows 终端。

## 🕘 版本历史

<details>
<summary>展开查看历史版本</summary>

| 日期 | 版本 | 更新内容 |
| :--- | :--- | :--- |
| 2026-12-07 | v0.5.0 | 新增场景分组与顺序启停、日志检索与高亮、配置备份导入和工作区恢复，改进启动识别与异常恢复 |
| 2026-11-29 | v0.4.1 | 修复终端输入与结束输出、日志刷新、会话收尾及托盘操作，改进配置编辑和更新检查 |
| 2026-11-29 | v0.4.0 | 新增应用内检查、下载和安装更新，按安装包类型校验更新签名 |
| 2026-11-28 | v0.3.2 | 修复终端输出衔接、会话重复操作与退出收尾阻塞，统一端口归属读数 |
| 2026-11-14 | v0.3.1 | 第三轮排查修复：32 位程序显示建议、托盘菜单竞态、外部 .bat 实例识别等 |
| 2026-11-10 | v0.3.0 | 已添加的应用可以编辑；停止等命令移出主线程，窗口不再冻结 |
| 2026-10-06 | v0.2.1 | 修复服务重启并简化终端操作 |
| 2026-10-04 | v0.2.0 | 查看端口并在确认后结束占用者 |
| 2026-10-02 | v0.1.1 | 首次使用修正 |
| 2026-10-02 | v0.1.0 | 初版发布 |

</details>

> 自 v0.3.0 起由本仓库维护发布；各版完整发布说明见 [docs/](docs/) 下 `RELEASE_NOTES_*.md` 与 [GitHub Releases](https://github.com/Civinar-Riley/Local-Console-Hub/releases)。

## 📜 声明与授权

本仓库与上游仓库均未附带 LICENSE 授权文件：默认情况下原作者保留所有权利。如需在 GitHub 查看之外使用、修改或再分发，请先与原作者确认授权。

## 🙏 致谢

- 感谢上游作者 [@q956085398-netizen](https://github.com/q956085398-netizen) 的 [Local-Console-Hub](https://github.com/q956085398-netizen/Local-Console-Hub)，本项目在其工作基础上继续维护与发布。
