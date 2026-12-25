# Agents and profiles

Plyfold starts each agent as an ACP server over stdio. This page lists the built-in agents and how profiles keep their keys and logins apart. For how the agents differ over ACP, see [probe-findings.md](probe-findings.md).

## Built-in agents

| Agent | Command Plyfold runs | Config directory variable | Key variables not inherited by non-default profiles |
|---|---|---|---|
| Claude Code | `npx -y @agentclientprotocol/claude-agent-acp@0.119.2` | `CLAUDE_CONFIG_DIR` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN` |
| Codex | `npx -y @agentclientprotocol/codex-acp@2.15.0` | `CODEX_HOME` | `OPENAI_API_KEY`, `CODEX_API_KEY` |
| OpenCode | `opencode acp` | `XDG_DATA_HOME` | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` |
| Antigravity | `agy_acp_server`, downloaded from the ACP Registry the first time a session needs it | `GEMINI_HOME` | `GEMINI_API_KEY` |

The adapter versions are pinned. OpenCode must already be installed and on your `PATH`. The others are fetched by `npx` on first use.

You can override these definitions or add other ACP agents in `config.toml` under `[agents.<name>]`. Profiles → Add agents also adds agents from the [ACP Registry](https://agentclientprotocol.com/registry): ones started through npx or uvx are pinned to the registry's version, and ones that ship as binaries are downloaded and checked against the registry's SHA-256. There is also a `mock` agent (`plyfold-mock-agent`) for development, which uses no tokens.

The same can be done on screen. Open an agent's default profile in Profiles:

- **Launch** shows the command, arguments and environment variables the agent starts with, and its version. Saving another launch writes it to `config.toml`. For a built-in agent this replaces Plyfold's own launch until you press Reset.
- **Update to …** appears when the ACP Registry has another version than the one the agent runs. Plyfold reads the registry when the Profiles screen opens and updates only when you press the button. A built-in agent keeps its config directory and key variables; Reset puts back the version Plyfold was tested with.
- **Remove** takes out an agent added from the registry or by hand, once no profile uses it. Built-in agents can only be reset.

Profiles → Add agents → Custom adds an ACP agent that is not in the registry (one you built, for example) by the command that starts it.

## Antigravity

Google is moving Gemini CLI users to Antigravity CLI, and since 2026-06-18 Gemini CLI no longer serves free, Google AI Pro and Ultra sign-ins. Gemini CLI is no longer built in; Antigravity is. Gemini CLI can still be added from the ACP Registry (Profiles → Add agents).

Antigravity is built in as `antigravity-acp`. Plyfold downloads it from the ACP Registry (checked against the registry's SHA-256) when you first start a session with it, so that start needs the network. Sign in once in a terminal with `agy`; Plyfold then reuses that login and signs in with `oauth-personal` when the agent asks. It has no fork, so no side chat.

Its profiles work as for the other agents: a Gemini API key (`GEMINI_API_KEY`), or a separate config directory through `GEMINI_HOME`, so each profile signs in with its own Google account. Plyfold signs in when the agent asks: with the key if the profile has one, otherwise through the browser.

## Profiles

A profile is an agent plus credentials plus, optionally, a config directory of its own. It authenticates in one of three ways: the CLI's own sign-in, the official API with a key, or a custom provider (a base URL plus a key).

- A default profile (just the agent name) passes your environment through unchanged and uses whatever login the CLI already has.
- A profile that sets keys or a separate config directory drops the variables in the last column of the table above from the inherited environment, so keys from your shell never leak into it.
- A separate config directory keeps the profile's login and history apart from your usual CLI setup.
- The connection test shows the configured model, the model the agent reports, and the time to first text. When the two models differ, sessions with that profile show the reported model in the pane header.
- Key fallback: a profile that uses an API key or a custom provider can name another such profile of the same agent to continue with when its key hits a rate or usage limit. Profiles that use a CLI sign-in or a subscription token cannot be a fallback, since moving between subscriptions may break the provider's terms.

API keys are kept in the OS credential store (the macOS Keychain, the Windows Credential Manager, or the Secret Service on Linux) under the service name `plyfold`, with the account `<profile>/<VARIABLE>`. They are passed to the agent only as environment variables at launch. The UI shows only the last four characters.

## Usage limits

The status bar shows subscription usage limits for profiles with a session tab open, and Profiles shows them too. Install the corresponding CLI on your `PATH` and sign in there.

Plyfold asks the CLI itself and never reads its tokens. It asks only when you open the usage list (at most every five minutes), press refresh or open a profile, never on its own in the background. One CLI of a kind runs at a time and is left to end by itself, because stopping it while it renews its sign-in can sign you out.

- Codex and Claude Code support separate config directories for usage checks.
- Antigravity usage checks use the default `agy` sign-in.
- OpenCode reads Go limits from the CLI's OpenCode Console sign-in and needs a CLI with the experimental usage limits API.
- A profile that uses a plugin provider with `usage` shows that provider's windows, read with the profile's key. See [plugins](plugins.md#providers).

## MCP servers

Settings → Connections sets up servers once for every profile (`[[mcp]]` at the top of `config.toml`), and a profile can add its own; a profile's server with the same name is used in place of the shared one. A server is a local command (stdio), or an HTTP or SSE address. HTTP and SSE servers can use a bearer token or custom headers, and stdio servers can get environment variables. Secret values are stored in the OS credential store.

An HTTP or SSE address must use `https://`. Plain `http://` is accepted only for a server on this machine, since the traffic carries the conversation.
