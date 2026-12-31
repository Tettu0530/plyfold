<img src="docs/assets/icon.png" width="96" height="96" alt="The Plyfold icon: a P made of two panes, one with a folded corner">

# Plyfold

**English** | [日本語](README.ja.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/Tettu0530/plyfold/actions/workflows/ci.yml/badge.svg)](https://github.com/Tettu0530/plyfold/actions/workflows/ci.yml)

Plyfold is a desktop app for running coding agents side by side and comparing what they produce. It drives existing agent CLIs (Claude Code, Codex, OpenCode and Antigravity) over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP). It runs on macOS and Windows, and in preview on Linux.

Plyfold does not implement its own agent loop. The agent CLI does the model calls, tool use and file edits. Plyfold launches it, shows what it does, answers its permission requests and handles the git side.

![Two sessions side by side working on the same prompt: Claude Code and Codex each follow their own plan and run their tests in separate worktrees](docs/assets/parallel-coding.png)

## Why

- **Multiple keys per CLI.** A *profile* is a CLI plus credentials plus, optionally, a config directory. You can have a `work` and a `default` profile for Claude Code, each with its own key or endpoint, and pick one per session. Keys stay in the OS credential store and reach the agent only as environment variables at launch.
- **One worktree per session.** Each agent works in its own git worktree, so parallel sessions don't edit the same files and your checkout stays as it is. Diffs come from git, not from the agent, so they look the same for every CLI.
- **Compare, then verify.** Give the same task to several agents, run your tests in each worktree, and merge the result you pick, with the evidence kept.

## Features

### Compare candidates

Choose Parallel compare on the new session screen and pick 2 to 4 profiles. Each gets the same prompt in a worktree of its own, and they open side by side.

- See each candidate's time, tokens, cost and changes, and a summary of what the candidates share and where they differ
- Run verification commands (tests, a type check, a build) in every worktree. Results are kept with the candidate's revision and marked stale when it changes
- Ask another agent for a verdict, review each candidate, or combine selected files into a new worktree
- Merge the candidate you pick. Past comparisons stay browsable by repository, profile and outcome

![Comparing two candidates: a summary of what they share and where they differ, a verdict, verification commands with their results, and each candidate's time, tokens, cost and changes, next to a diff](docs/assets/compare-candidates.png)

### Sessions and panes

- Start from a GitHub link: a repository, a branch, a pull request or an issue
- Sessions grouped by repository in the sidebar, with their status (Working, Waiting for permission, Stalled, Idle, Stopped, Error)
- Split any pane in any direction (⌘\ right, ⌘⇧\ down), drag sessions and panes to rearrange them, and resize by dragging the boundaries
- The transcript shows messages, thoughts, tool calls, inline diffs, the agent's plan and running subagents
- Side chat (⌘J) asks about a session in a fork beside it, answered from the conversation alone, while the session keeps working
- Hand a session over to another profile, or have another agent review each turn's diff
- A task queue runs a set number of sessions at a time
- Sessions can be reopened later. If the agent supports `session/load`, the conversation context comes back too

![A session running tests with a side chat open beside it, answering a question about the main conversation](docs/assets/side-chat.png)

### Composer

- Model, effort and mode switches (⇧⇥ cycles modes), with context usage, tokens, tok/s and cost where the agent reports them
- `@` to mention a file from the working directory, a skill, a session to send the message to, or a profile to hand the work to; `/` for the agent's slash commands
- Attach images and files from the + menu, with ⌘U, by pasting or by dropping them on a pane
- Messages typed during a turn are queued and sent when the turn ends

### Git and diffs

- The changes (⌘⇧D) in the side panel or a pane, built from git, in unified and split layouts. Comment on line ranges and send the comments to the agent as one review request
- A Git tab in the side panel, or a pane, with the branch, upstream, pull request and its checks, logs and review comments to hand to the agent, and the commit history. Commit, push, pull, merge into the original branch, open a pull request with `gh`, or discard
- Open a worktree in Zed, Cursor, VS Code or the file manager

### Profiles and keys

- Three kinds of authentication per profile: the CLI's own sign-in, the official API with a key, or a custom provider (base URL plus key)
- A connection test that compares the configured model with the one the agent reports
- Subscription usage limits in the status bar, key fallback when a key hits a limit, and resuming a prompt when the limit lifts
- MCP servers shared by every profile or set per profile, with tokens and headers kept in the OS credential store

See [docs/agents.md](docs/agents.md) for the details.

### Built-in tools

- A browser pane for dev servers the agent started or any site (a native webview, so sites that forbid framing work and sign-ins stay)
- Terminals in the session's folder, and a viewer for Markdown and local files
- [Open Artifacts](https://open-artifacts.ai/): ask an agent that supports stdio MCP to make a slide deck or a whiteboard, then browse and edit it from the Browser start page. Artifacts are kept per session, apart from the worktree

![A slide deck artifact open in the Artifacts pane next to the session that made it](docs/assets/open-artifact.png)

### On your phone and your other computers

- Follow sessions, answer permissions and questions, and send messages from your phone, with notifications when a session needs you
- Link your computers: each shows the other's sessions beside its own, and `@` hands work to a profile there
- It runs over your own Tailscale network. No account, and no server run by Plyfold's makers. Off until you turn it on

See [docs/remote.md](docs/remote.md) for the setup, and what a phone and a linked computer may do. Plyfold can also run without a window on another machine: see [docs/server.md](docs/server.md).

The app also has ⌘K search, notifications for finished turns and permission requests, changeable keyboard shortcuts, in-app updates, and an event log of every ACP message with secrets redacted.

## Supported agents

| Agent | How Plyfold starts it |
|---|---|
| Claude Code | `npx` (ACP adapter) |
| Codex | `npx` (ACP adapter) |
| OpenCode | `opencode acp` (install `opencode` first) |
| Antigravity | Downloaded from the ACP Registry on first use. Sign in once with `agy` |

More agents can be added from the [ACP Registry](https://agentclientprotocol.com/registry) (Profiles → Add agents) or in `config.toml`. Pinned versions, environment variables and notes for each agent are in [docs/agents.md](docs/agents.md).

## Install

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/Tettu0530/plyfold/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/Tettu0530/plyfold/main/install.ps1 | iex
```

The scripts fetch the newest release, check it against its checksums and install it: `Plyfold.app` in Applications on macOS, the `.deb` (or an AppImage where there is no apt) on Linux, and a per-user install on Windows. After that, the app updates itself.

You can also download the files from the [releases](https://github.com/Tettu0530/plyfold/releases): a `.dmg` for macOS (Apple silicon and Intel), a `.exe` or `.msi` for Windows 10/11, and an AppImage or `.deb` for Linux.

**The builds are not signed yet.** A file fetched with the scripts is not flagged as downloaded from the internet, so the system does not stop it. If you download a file yourself, the system warns you the first time; the release notes say how to open it anyway.

You also need the agent CLIs you want to use, with their logins or API keys. `npx` (bundled with [Node.js](https://nodejs.org)) is enough for Claude Code and Codex. For pull requests from the Git pane, install the [GitHub CLI](https://cli.github.com) and log in.

## Where settings and data live

| OS | Folder |
|---|---|
| macOS | `~/Library/Application Support/plyfold/` |
| Windows | `%APPDATA%\plyfold\` |
| Linux | `~/.local/share/plyfold/` |

| Path | Contents |
|---|---|
| `config.toml` | Profiles, agent overrides and MCP servers |
| `settings.json` | App settings |
| `plyfold.db` | Sessions, comparisons and the ACP event log (SQLite) |
| `remote.json` | Phones and computers paired with Plyfold Remote, with hashes of their tokens |
| `links.json` | Your other computers and their addresses. Their tokens are in the credential store of the operating system |
| `worktrees/` | One git worktree per session |
| `profiles/<name>/` | Separate config directories for profiles that use one |

API keys are not in these files. They are kept in the OS credential store under the service name `plyfold`.

## Building from source

Requirements:

- macOS, Windows 10/11, or Linux with WebKitGTK 4.1
- macOS: Xcode Command Line Tools. Windows: the Microsoft C++ Build Tools and WebView2 (already part of Windows 11). Linux: the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/#linux) plus libdbus (Debian and Ubuntu: `libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev libdbus-1-dev`), and a Secret Service such as GNOME Keyring or KWallet
- Rust, latest stable (via [rustup](https://rustup.rs)). The workspace uses edition 2024
- Node.js 22.18 or later, with npm
- git

```sh
git clone https://github.com/Tettu0530/plyfold.git
cd plyfold/apps/desktop
npm install
npm run tauri dev
```

`npm run tauri dev` starts the Vite dev server on port 1420 and builds and launches the app. The first Rust build takes a while. `npm run tauri build` builds an unsigned app bundle.

Tests:

```sh
cargo test --workspace     # from the repository root
cd apps/desktop && npm test
```

A headless development CLI drives the same engine:

```sh
cargo run -p plyfold-cli -- profiles
cargo run -p plyfold-cli -- start claude --repo /path/to/repo
```

## Project layout

```
apps/desktop/          Tauri 2 app: React + TypeScript UI (src/), the window in Rust (src-tauri/)
crates/
  plyfold-acp          ACP client (JSON-RPC over stdio) and plyfold-mock-agent
  plyfold-profile      Profiles, credential storage, built-in agent definitions
  plyfold-store        Sessions, comparisons and the event log (SQLite)
  plyfold-worktree     Per-session worktrees, diffs, commit / merge / PR / discard
  plyfold-core         The engine: ties the crates above together and emits events to the UI
  plyfold-host         The app without its window: commands, settings, Remote, linked computers, terminals
  plyfold-i18n         Engine messages in every UI language
  plyfold-cli          Development CLI
  plyfold-probe        ACP checks and benchmarks across agents
docs/                  Agent notes, design notes, i18n rules, probe findings, screenshots
tools/                 Liquid Glass motion experiments and a comparison history script
```

See [DESIGN.md](DESIGN.md) for the design decisions.

## Languages

The UI is available in Japanese, English, Simplified Chinese, Spanish, Portuguese, French, Korean and Russian. It follows the system language and falls back to English. You can change it in Settings.

## Status

Plyfold is early. Expect rough edges, and changes to `config.toml` and the database between 0.x releases. [ROADMAP.md](ROADMAP.md) lists what is planned on the way to 1.0, and [CHANGELOG.md](CHANGELOG.md) what each release changed.

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security issue, see [SECURITY.md](SECURITY.md) and do not open a public issue.

## Acknowledgements

Plyfold is built on [Tauri](https://tauri.app), [React](https://react.dev), [Radix UI](https://www.radix-ui.com) with [shadcn/ui](https://ui.shadcn.com) patterns, [Zustand](https://zustand.docs.pmnd.rs) and the [Agent Client Protocol](https://agentclientprotocol.com). It ships the [Geist and Geist Mono](https://vercel.com/font) typefaces (SIL Open Font License 1.1), icons from [Lucide](https://lucide.dev) (ISC) and agent logos from [Simple Icons](https://simpleicons.org) (CC0). Product names and logos belong to their owners; Plyfold is not affiliated with Anthropic, OpenAI, Google or the OpenCode project.

The screenshots use made-up sessions and numbers.

## License

[MIT](LICENSE)
