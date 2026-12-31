<img src="docs/assets/icon.png" width="96" height="96" alt="Plyfold 图标：由两个窗格组成的字母 P，其中一个窗格折起了一角">

# Plyfold

[English](README.md) | [日本語](README.ja.md) | **简体中文**

[![CI](https://github.com/Tettu0530/plyfold/actions/workflows/ci.yml/badge.svg)](https://github.com/Tettu0530/plyfold/actions/workflows/ci.yml)

Plyfold 是一款桌面应用，用于并排运行多个编程智能体并比较它们的结果。它通过 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）驱动现有的智能体 CLI（Claude Code、Codex、OpenCode 和 Antigravity）。支持 macOS 和 Windows，Linux 版本目前为预览版。

Plyfold 没有自己的智能体循环。模型调用、工具执行和文件编辑都由智能体 CLI 完成。Plyfold 负责启动 CLI、展示它的操作、回应权限请求，并处理 git 相关的工作。

> 本文档译自英文版 [README.md](README.md)。如有出入，以英文版为准。

![并排显示两个接收相同指令的会话：Claude Code 和 Codex 各自按照自己的计划，在不同的 worktree 中运行测试](docs/assets/parallel-coding.png)

## 为什么选择 Plyfold

- **一个 CLI，多个密钥。** *配置文件*由 CLI、凭据以及可选的独立配置目录组成。例如可以为 Claude Code 创建 `work` 和 `default` 两个配置文件，各自使用不同的密钥或接入地址，并在每个会话中选择其一。密钥保存在系统的凭据存储中，只在启动时以环境变量的形式传给智能体。
- **每个会话一个 worktree。** 每个智能体都在自己的 git worktree 中工作，并行的会话不会修改同一个文件，你自己的检出也保持不变。差异来自 git 而不是智能体的报告，因此所有 CLI 的显示方式都一致。
- **先比较，再验证。** 把同一个任务交给多个智能体，在各自的 worktree 中运行测试，然后合并你选中的结果，判断依据也会被保留。

## 功能

### 比较候选

在新建会话界面中选择“并行比较”，再选择 2 到 4 个配置文件。每个配置文件会在自己的 worktree 中收到相同的指令，并排打开。

- 查看每个候选的耗时、令牌、费用和更改，以及候选之间共同点与差异的摘要
- 在每个 worktree 中运行验证命令（测试、类型检查、构建）。结果与候选的版本绑定保存，候选发生变化后会标记为过期
- 可以请其他智能体给出判定、逐个审查候选，或把选中的文件合并到新的 worktree 中
- 合并你选中的候选。过去的比较可以按仓库、配置文件和结果浏览

![比较两个候选的界面：共同点与差异的摘要、判定、验证命令及其结果，以及每个候选的耗时、令牌、费用和更改，旁边是差异视图](docs/assets/compare-candidates.png)

### 会话与窗格

- 可以从 GitHub 链接开始：仓库、分支、拉取请求或 Issue
- 侧边栏按仓库对会话分组，并显示状态（运行中、等待授权、无响应、空闲、已停止、错误）
- 窗格可以向任意方向拆分（⌘\ 向右，⌘⇧\ 向下），拖动会话和窗格即可重新排列，拖动边界可调整大小
- 对话中显示消息、思考过程、工具调用、内联差异、智能体的计划以及正在运行的子智能体
- 侧边对话（⌘J）会在旁边打开会话的只读分叉，用来提问，原会话继续工作
- 可以把会话交接给另一个配置文件，或让另一个智能体审查每一轮的差异
- 任务队列按设定的数量依次运行会话
- 会话可以稍后重新打开。如果智能体支持 `session/load`，对话上下文也会恢复

![正在运行测试的会话旁打开了侧边对话，正在回答关于主对话的问题](docs/assets/side-chat.png)

### 输入框

- 切换 model、effort 和 mode（⇧⇥ 依次切换 mode）。智能体提供相关数据时，还会显示上下文用量、令牌、tok/s 和费用
- 输入 `@` 引用工作目录中的文件，输入 `/` 补全智能体的斜杠命令
- 可以通过 + 菜单、⌘U、粘贴或拖放到窗格来附加图片和文件
- 在一轮进行中输入的消息会进入队列，在本轮结束后发送

### Git 与差异

- 差异窗格（⌘⇧D）显示由 git 生成的更改，支持统一和左右两种布局。可以对行范围添加评论，并作为一次审查请求发送给智能体
- Git 窗格显示分支、上游、拉取请求及其检查结果，以及提交历史。失败检查的日志和审查评论可以选中后交给智能体。可以提交、推送、拉取、合并到原分支、用 `gh` 创建拉取请求，或丢弃更改
- 可以在 Zed、Cursor、VS Code 或文件管理器中打开 worktree

### 配置文件与密钥

- 每个配置文件可选三种认证方式：CLI 自身的登录、使用密钥的官方 API，或自定义提供商（基础 URL 加密钥）
- 连接测试会比较设置的模型和智能体实际报告的模型
- 状态栏显示订阅的用量上限。密钥达到上限时可切换到另一个密钥，上限解除后会重新发送指令
- MCP 服务器可以在所有配置文件间共享，也可以按配置文件单独设置。令牌和请求头保存在系统的凭据存储中

详情请参阅 [docs/agents.md](docs/agents.md)（英文）。

### 内置工具

- 浏览器窗格可以打开智能体启动的开发服务器或任意网站。它使用原生 WebView，因此禁止嵌入的网站也能显示，登录状态也会保留
- 可以在会话的文件夹中打开终端，还有用于 Markdown 和本地文件的查看器
- 内置 [Open Artifacts](https://open-artifacts.ai/)。让支持 stdio MCP 的智能体制作幻灯片或白板，然后在 Artifacts 窗格中浏览和编辑。制品按会话保存，与 worktree 分开

![在会话旁的 Artifacts 窗格中打开的幻灯片制品](docs/assets/open-artifact.png)

### 在手机上使用

- 在手机上查看会话、回答授权请求和问题、发送消息。会话需要你处理时会收到通知
- 通过你自己的 Tailscale 网络连接。无需账号，也没有由 Plyfold 开发者运营的服务器。默认关闭

设置步骤和手机可执行的操作请参阅 [docs/remote.md](docs/remote.md)（英文）。

此外还有 ⌘K 搜索、轮次结束和授权请求的通知、可自定义的键盘快捷键以及应用内更新。所有 ACP 消息都会写入事件日志，其中的机密信息会被隐藏。

## 支持的智能体

| 智能体 | Plyfold 的启动方式 |
|---|---|
| Claude Code | `npx`（ACP 适配器） |
| Codex | `npx`（ACP 适配器） |
| OpenCode | `opencode acp`（需先安装 `opencode`） |
| Antigravity | 首次使用时从 ACP Registry 下载。需先用 `agy` 登录一次 |

其他智能体可以通过 [ACP Registry](https://agentclientprotocol.com/registry)（配置文件 → 添加智能体）或 `config.toml` 添加。固定的版本、环境变量和各智能体的注意事项见 [docs/agents.md](docs/agents.md)（英文）。

## 安装

macOS 和 Linux：

```sh
curl -fsSL https://raw.githubusercontent.com/Tettu0530/plyfold/main/install.sh | sh
```

Windows（PowerShell）：

```powershell
irm https://raw.githubusercontent.com/Tettu0530/plyfold/main/install.ps1 | iex
```

脚本会获取最新的发布版本，校验其校验和后进行安装：macOS 上将 `Plyfold.app` 放入"应用程序"文件夹，Linux 上使用 `.deb`（没有 apt 时使用 AppImage），Windows 上按用户安装。之后应用会自行更新。

也可以从 [Releases](https://github.com/Tettu0530/plyfold/releases) 直接下载：macOS 为 `.dmg`（Apple 芯片和 Intel），Windows 10/11 为 `.exe` 或 `.msi`，Linux 为 AppImage 或 `.deb`。

**构建尚未签名。** 通过脚本获取的文件不会被标记为"从互联网下载"，因此系统不会阻止它。如果你自己下载，首次打开时系统会发出警告，打开方法见发布说明。

你还需要安装想使用的智能体 CLI，并准备好其登录或 API 密钥。Claude Code 和 Codex 只需要 `npx`（随 [Node.js](https://nodejs.org) 附带）。如需从 Git 窗格创建拉取请求，请安装 [GitHub CLI](https://cli.github.com) 并登录。

## 设置与数据的位置

| 系统 | 文件夹 |
|---|---|
| macOS | `~/Library/Application Support/plyfold/` |
| Windows | `%APPDATA%\plyfold\` |
| Linux | `~/.local/share/plyfold/` |

| 路径 | 内容 |
|---|---|
| `config.toml` | 配置文件、智能体定义的覆盖和 MCP 服务器 |
| `settings.json` | 应用设置 |
| `plyfold.db` | 会话、比较记录和 ACP 事件日志（SQLite） |
| `remote.json` | 与 Plyfold Remote 配对的手机（仅保存令牌的哈希） |
| `worktrees/` | 每个会话的 git worktree |
| `profiles/<name>/` | 使用独立配置目录的配置文件的目录 |

API 密钥不会写入这些文件，而是以服务名 `plyfold` 保存在系统的凭据存储中。

## 从源码构建

需要：

- macOS、Windows 10/11，或带有 WebKitGTK 4.1 的 Linux
- macOS：Xcode Command Line Tools。Windows：Microsoft C++ Build Tools 和 WebView2（Windows 11 已自带）。Linux：[Tauri 的前置依赖](https://v2.tauri.app/start/prerequisites/#linux)和 libdbus（Debian 和 Ubuntu 为 `libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev libdbus-1-dev`），以及 GNOME Keyring 或 KWallet 等 Secret Service
- Rust 最新稳定版（通过 [rustup](https://rustup.rs) 安装）。工作区使用 edition 2024
- Node.js 22.18 或更高版本，以及 npm
- git

```sh
git clone https://github.com/Tettu0530/plyfold.git
cd plyfold/apps/desktop
npm install
npm run tauri dev
```

`npm run tauri dev` 会在 1420 端口启动 Vite 开发服务器，然后构建并启动应用。第一次 Rust 构建需要一些时间。`npm run tauri build` 会构建未签名的应用包。

测试：

```sh
cargo test --workspace     # 在仓库根目录
cd apps/desktop && npm test
```

还有一个无界面的开发用 CLI，驱动同一个引擎：

```sh
cargo run -p plyfold-cli -- profiles
cargo run -p plyfold-cli -- start claude --repo /path/to/repo
```

## 目录结构

```
apps/desktop/          Tauri 2 应用：React + TypeScript 界面（src/）和 Rust 窗口部分（src-tauri/）
crates/
  plyfold-acp          ACP 客户端（基于 stdio 的 JSON-RPC）和 plyfold-mock-agent
  plyfold-profile      配置文件、凭据存储、内置智能体的定义
  plyfold-store        会话、比较记录和事件日志（SQLite）
  plyfold-worktree     每个会话的 worktree、差异、提交、合并、PR、丢弃
  plyfold-core         引擎：整合上述 crate 并向界面发送事件
  plyfold-host         不含窗口的应用主体：命令、设置、Remote、已链接的电脑、终端
  plyfold-i18n         引擎消息（与界面相同的所有语言）
  plyfold-cli          开发用 CLI
  plyfold-probe        跨智能体的 ACP 检查和基准测试
docs/                  智能体说明、设计笔记、i18n 规则、调查结果、截图
tools/                 Liquid Glass 动效实验和比较历史脚本
```

设计上的决定见 [DESIGN.md](DESIGN.md)（英文）。

## 语言

界面支持日语、英语、简体中文、西班牙语、葡萄牙语、法语、韩语和俄语。默认跟随系统语言，不支持时使用英语。可以在设置中更改。

## 现状

Plyfold 仍处于早期阶段，会有不完善之处，0.x 版本之间 `config.toml` 和数据库可能会发生变化。1.0 之前的计划见 [ROADMAP.md](ROADMAP.md)，各版本的更改见 [CHANGELOG.md](CHANGELOG.md)（均为英文）。

## 参与贡献

欢迎贡献。请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和[行为准则](CODE_OF_CONDUCT.md)。如需报告安全问题，请按 [SECURITY.md](SECURITY.md) 的说明处理，不要公开提交 issue。

## 致谢

Plyfold 基于 [Tauri](https://tauri.app)、[React](https://react.dev)、[Radix UI](https://www.radix-ui.com)（遵循 [shadcn/ui](https://ui.shadcn.com) 的模式）、[Zustand](https://zustand.docs.pmnd.rs) 和 [Agent Client Protocol](https://agentclientprotocol.com) 构建。附带 [Geist 和 Geist Mono](https://vercel.com/font) 字体（SIL Open Font License 1.1）、[Lucide](https://lucide.dev) 图标（ISC）以及 [Simple Icons](https://simpleicons.org) 的智能体标志（CC0）。产品名称和标志归各自所有者所有；Plyfold 与 Anthropic、OpenAI、Google 及 OpenCode 项目无关。

截图中的会话和数字均为虚构。

## 许可证

[MIT](LICENSE)
