# Local plugins

Status: commands, providers and packages since 0.21; transforms and reports since 0.21.1; hooks (schema 3) and integrations (schema 4) since 0.22; permission,
pull request and branch status hooks and sources (schema 5) since 0.25; context readers (schema 6) since 0.27; themes (schema 7) since 0.29.

This is the design. To write a plugin, start with [plugin-guide.md](plugin-guide.md).

## Goals

- Let a person add their own slash commands to Plyfold without changing the app.
- Let a plugin add a model provider: an API service that Claude Code, Codex or OpenCode can reach with a base URL
  and a key (for example OpenKodo). Picking it sets up profiles, lists its models and shows its usage limits.
- Grow in steps, each gated by the manifest `schema`: declarations first (schema 1), then small sandboxed
  functions (transforms, schema 2), then hooks with declared permissions (schema 3).
- Make the format versioned from the start, so later versions can add capabilities without breaking old plugins.

## Non-goals

- Running native code, WASM or arbitrary external commands. Plugin JavaScript runs only in Plyfold's QuickJS
  sandbox, with no network, files, timers or keys, and reaches Plyfold only through the calls its permissions allow.
- Auto-update of plugins, or a registry anyone can publish to. (Official plugins are listed in the app, see Official
  plugins; any other plugin can be shared as a package file, see Packages.)
- Changing agent behavior, permissions, or the transcript.

## Where plugins live

| Scope | Path | Trust |
| --- | --- | --- |
| User | `<config dir>/plugins/<id>/plugin.json` | Trusted. The person put it there |
| Repository | `<repo>/.plyfold/plugins/<id>/plugin.json` | Asks once per repository and per content hash |

A repository plugin is untrusted until the person approves it. Approval is stored per (repository, plugin id,
hash of the manifest and its files). Any change to the files asks again. A user plugin with the same id wins
over a repository plugin, and the repository one is shown as shadowed.

## Manifest

```json
{
  "schema": 1,
  "id": "release-notes",
  "name": "Release notes",
  "version": "0.1.0",
  "description": "Draft release notes from the commits since the last tag",
  "permissions": [],
  "commands": [
    {
      "name": "release-notes",
      "description": "Draft release notes since the last tag",
      "hint": "[tag]",
      "prompt": "prompts/release-notes.md"
    }
  ]
}
```

- `schema`: integer. Plyfold refuses a plugin whose schema is newer than it understands and says why.
- `id`: lowercase letters, digits and hyphens. Unique within a scope.
- `permissions`: empty before schema 3. From schema 3, what the plugin's hooks may do (see Hooks). An unknown or
  undeclared kind is rejected, not ignored.
- `commands[].name`: same character set as `id`. Must not collide with a command the agent offers; on a collision
  the agent's command wins and the plugin's is listed as shadowed.
- `commands[].prompt`: path relative to the plugin folder, inside it (no `..`, no absolute paths, no symlinks
  leaving the folder). Markdown text.

## Providers

A provider is declared under `providers`. Plyfold only sends requests to the URLs a provider declares, all of
which must be `https`, and only with the key the person entered for a profile that uses it.

```json
{
  "schema": 1,
  "id": "openkodo",
  "name": "OpenKodo",
  "version": "0.1.0",
  "permissions": [],
  "providers": [
    {
      "id": "openkodo",
      "name": "OpenKodo",
      "icon": "icon.svg",
      "key": { "prefix": "ok_live_", "url": "https://openkodo.dev" },
      "endpoints": {
        "anthropic": "https://api.openkodo.dev",
        "openai": "https://api.openkodo.dev/v1"
      },
      "models": {
        "url": "https://api.openkodo.dev/v1/models",
        "list": "/data",
        "id": "/id",
        "efforts": "/reasoning_efforts"
      },
      "usage": {
        "url": "https://api.openkodo.dev/api/plugin/usage",
        "plan": "/plan",
        "windows": [
          { "minutes": 300, "used_percent": "/window_5h_used_pct", "resets_at": "/resets_5h_at" },
          { "minutes": 10080, "used_percent": "/window_7d_used_pct", "resets_at": "/resets_7d_at" },
          { "minutes": 43200, "name": "Plan", "used_percent": "/plan_used_pct", "resets_at": "/period_end" }
        ]
      }
    }
  ]
}
```

- `endpoints`: the base URL for each API family. `anthropic` serves Claude Code (Messages API); `openai` serves
  Codex (Responses API) and OpenCode (Chat Completions). An agent whose family is missing cannot use the provider.
- `models` and `usage` are optional. Their fields are JSON Pointers (RFC 6901) into the response. `list` points at
  the array of models; `id` and `efforts` are read from each entry.
- `resets_at` accepts epoch seconds, epoch milliseconds or an RFC 3339 time. `used_percent` is 0 to 100.
- Requests send `Authorization: Bearer <key>`. The key never appears in a command line or a log.
- Responses are capped (1 MB) and requests time out after 15 seconds. A failed read shows the usage as unavailable,
  with the reason, and never blocks a session.

### Transforms

When pointers are not enough (a share computed from amounts, a list to filter), `models` or `usage` can name a
transform instead (schema 2). A transform is a `.js` file in the plugin folder that declares one function:

```js
// usage.js
function transform(response) {
  return {
    plan: response.tier,
    windows: [{ minutes: 300, used_percent: (response.spent / response.cap) * 100, resets_at: response.reset }],
  };
}
```

```json
"usage": { "url": "https://api.example.dev/usage", "transform": "usage.js" }
```

- `models` returns `[{ id, name?, efforts? }]`. `usage` returns `{ plan?, windows: [{ minutes?, name?, used_percent,
  resets_at? }] }`. Entries of another shape are skipped; a wrong top-level shape shows the usage as unavailable.
- Plyfold still makes the request, to the declared URL with the profile's key, and passes only the parsed response.
- The function runs in QuickJS, the same engine as workflows, in a runtime of its own: no `plyfold` object, no
  network, files, timers or keys. It may compute for 2 seconds with 32 MB of memory; the input is capped at 2 MB and
  what it returns at 512 KB. The source is at most 64 KB.
- A schema 1 plugin that names a transform is refused, so an older Plyfold never reads a provider it would get wrong.

## Reports

A report reads the outcome of a verification command (Compare → Checks) into counts and failures, shown beside the
command and kept with the comparison's evidence. Declared under `reports` (schema 2):

```json
"reports": [
  {
    "id": "cargo-test",
    "name": "cargo test",
    "commands": ["cargo test", "cargo nextest run"],
    "files": [],
    "transform": "cargo-test.js"
  }
]
```

- `commands`: the commands it reads, as typed or as their start (`cargo test` also matches `cargo test -p core`, not
  `cargo tests`). A `cd <folder> &&` in front is skipped. The first loaded plugin whose report matches is used.
- `files`: up to 8 paths in the session's folder to pass along, such as a JUnit XML file. Each is given as text, or
  `null` when it is missing, larger than 1 MB or outside the folder.
- The transform receives `{ command, exit_code, output, files }` (`output` is the end of what the command printed)
  and returns `{ passed, failed, skipped?, failures?: [{ name, message?, file?, line? }] }`. It runs under the same
  limits as any transform. A report that fails or returns another shape leaves the check as it was.
- A report reads only after a command finished with a pass or a failure. It never changes that status.

[examples/plugins/cargo-test-report](../examples/plugins/cargo-test-report) reads `cargo test` output.

## Hooks

A hook is a handler Plyfold runs when something happens to a session (schema 3). The plugin declares its hooks and
the permissions they use:

```json
{
  "schema": 3,
  "id": "lint-after-turn",
  "name": "Lint after a turn",
  "permissions": ["git:read", "checks:run", "session:prompt"],
  "hooks": [{ "on": "turn_end", "script": "turn-end.js" }]
}
```

- `on`: `turn_end` (a turn ended without an error), `before_merge` (the session's branch is about to be merged),
  `session_created`, `compare_end` (a comparison ended: a run was taken and merged; the hook runs on that run's
  session). Schema 5 adds `permission_request` (the agent asks to use a tool), `pr_create` (a pull request is about
  to be opened for the session's branch) and `branch_status` (the Git pane reads the branch's status).
- `script`: a `.js` file in the plugin folder, at most 64 KB, that declares `function handle(event)` (it may be
  `async`).
- The handler runs in QuickJS in a runtime of its own, like a transform: no files, timers or keys, and no network
  beyond `plyfold.fetch` to the hosts it declares (schema 4, see Integrations). It may
  compute for 2 seconds at a time with 32 MB of memory, and run for 15 minutes in all, waiting included.
- The hooks of a session's plugins run one after another: the user's plugins, and the repository's once approved.
  The Plugins screen lists each plugin's hooks and permissions in plain words, and can turn a plugin's hooks off.
  Installing a package shows them before anything is added.
- A hook that throws or runs past a limit is reported in the session as a warning and stops nothing.

### The event

```json
{
  "on": "turn_end",
  "session": { "id": "s1a2…", "title": "Fix the parser", "profile": "claude", "agent": "claude",
               "branch": "plyfold/s1a2…", "repo": "plyfold" },
  "stop_reason": "end_turn"
}
```

No paths are passed: `repo` is the repository folder's name. Each event adds its own facts:

| `on` | Adds |
| --- | --- |
| `turn_end` | `stop_reason` |
| `before_merge` | `target`: the branch checked out in the repository, which the merge goes into |
| `session_created` | nothing |
| `compare_end` | `comparison`: `{ title, taken, runs: [{ session, profile, branch, files, added, removed, checks: [{ command, status }] }] }` |
| `permission_request` | `tool`: `{ title, kind, subagent }`; `subagent` is true when a subagent asks |
| `pr_create` | `target`: the branch checked out in the repository, which the pull request goes into |
| `branch_status` | nothing |

### What a hook can do

Each call needs a permission; a call the plugin has not declared throws, and never reaches Plyfold.

| Permission | Calls |
| --- | --- |
| `git:read` | `plyfold.git.changedFiles()` → `[{ path, added, removed, untracked, binary }]`; `plyfold.git.diffStat()` → `{ files, added, removed }` (the session's changes since its base) |
| `checks:run` | `plyfold.checks.commands()` → the repository's checks (the Repositories screen); `plyfold.checks.run(command)` → `{ command, status, exit_code, output, truncated, duration_ms }` for one of them, run in the session's folder |
| `session:prompt` | `plyfold.session.prompt(text)` sends a message to the session |
| `notify` | `plyfold.notify(title, body)` posts a system notification about the session |

- `checks.run` runs only a command listed in the repository's checks, so a plugin cannot run a command the person
  has not set up. At most two run at once across all hooks; each is stopped after 10 minutes, and `output` is the
  last 32 KB of what it printed.
- A turn started by `session.prompt` from a hook runs no `turn_end` hooks when it ends, so a hook cannot loop.
- `before_merge` may return `{ block: "reason" }`: Plyfold refuses the merge and shows the plugin's name and the
  reason.
- `pr_create` may return `{ title, body }` (either may be left out): the first plugin that gives one is used for
  the pull request, in place of the session's title and Plyfold's default body. A title is cut at 256 characters
  and a body at 60 KB.
- `branch_status` returns `{ state, label, url }`: `state` is `pass`, `fail`, `pending` or `neutral`; `label` is a
  short text (up to 120 characters); `url`, which must start with `https://`, opens from the row. The Git pane
  shows one row per plugin under the pull request. Answers are kept for 60 seconds, and refreshing the pane asks
  again. A hook that fails shows its message in the row instead of a warning in the session.
- The other hooks' return values are not read.

[examples/plugins/lint-after-turn](../examples/plugins/lint-after-turn) runs the repository's lint check after a turn
that changed files and sends any problems to the agent.

### Sources (schema 5)

A source lists items from a service, such as a tracker's open issues. The new session draft shows **From an issue**
when a loaded plugin declares one; picking an item fills the prompt with its title, text and link, which the person
can edit before starting a session or a comparison.

```json
{
  "schema": 5,
  "id": "github-issues",
  "name": "GitHub issues",
  "permissions": ["network:api.github.com"],
  "secrets": [{ "name": "repo", "label": "Repository (owner/name)" }, { "name": "token", "label": "Token" }],
  "sources": [{ "id": "issues", "name": "GitHub issues", "script": "issues.js" }]
}
```

- `id`: lowercase letters, digits and hyphens; `name`: 1 to 80 characters, shown in the draft; at most 8 sources.
- `script` declares `function handle(event)` and is called with `{ on: "source", source, query }`, where `query` is
  what the person typed (up to 200 characters, empty at first).
- It returns `[{ id, title, url, body }]`: `id` and `title` are required (a number is read as text), `url` must
  start with `https://`, and `body` is cut at 16 KB. At most 100 items are read.
- A source runs in the same sandbox as a hook, for at most 30 seconds. It is about no session, so it may only call
  `plyfold.fetch` to its declared hosts, with its secrets; any other call throws.
- The Plugins screen and the install dialog list a plugin's sources with what it can reach.

[examples/plugins/github-issues](../examples/plugins/github-issues) lists a repository's open issues.

### Integrations (schema 4)

A hook can reach a service on the network, one declared host at a time, with keys Plyfold keeps for it:

```json
{
  "schema": 4,
  "id": "slack-on-turn-end",
  "name": "Slack on turn end",
  "permissions": ["git:read", "network:hooks.slack.com"],
  "secrets": [{ "name": "webhook_url", "label": "Incoming webhook URL", "url": "https://api.slack.com/messaging/webhooks" }],
  "hooks": [{ "on": "turn_end", "script": "turn-end.js" }]
}
```

- `network:<host>` allows `plyfold.fetch` to that host: one public DNS name in lowercase, with no scheme, port, path,
  wildcard, IP address or local name (`localhost`, `.local`). Declare one permission per host. The install dialog and
  the Plugins screen show each as "Connect to <host>".
- `secrets`: values the person enters on the Plugins screen (`name`: lowercase letters, digits and underscores;
  `label`; `url`: where to get one). They are kept in the OS credential store (the macOS Keychain, the Windows Credential Manager or the Secret Service on Linux) under the plugin's folder, so another
  plugin with the same id cannot read them. Secrets need at least one `network:` permission.
- `plyfold.fetch(url, { method, headers, body })` → `{ status, ok, text, json }`. `method` is GET (the default),
  POST, PUT, PATCH or DELETE; a `body` that is not a string is sent as JSON. Write a secret as `{{secret:name}}` in
  the URL, a header value or the body: Plyfold fills it in, so the handler never sees it, and replaces any secret
  value that comes back in the response with `[secret]`. A secret may be the whole URL (a webhook); the request is
  sent only if the URL, once filled in, is https on a declared host.
- Requests are HTTPS only, follow no redirects, time out after 15 seconds, send at most 256 KB and read at most
  1 MB. A hook run may make 20 requests.

[examples/plugins/slack-on-turn-end](../examples/plugins/slack-on-turn-end) posts to a Slack channel when a turn ends.

### Using a provider

- New profile → choose "Custom provider", then pick the provider (with its icon) instead of "Manual". Picking it
  fills the base URL for the chosen agent, locks it, and shows the key prefix and where to get a key. The profile remembers the provider (`provider` in
  `config.toml`), so one key can back a Claude Code and a Codex profile.
- When the provider declares `models`, the model field suggests the provider's models once a key is entered. A
  name outside the list is still accepted.
- When it declares `usage`, the status bar and Profiles show its windows like a subscription's.

## Packages

A `.plyfold-plugin` file is a zip of one plugin folder, with `plugin.json` at the top of the archive or inside its
only folder. It installs into the user plugin folder:

- with Manual install on the Plugins screen;
- by dropping the file anywhere on the window (it is installed, not attached);
- by opening it from Finder or Explorer (the app registers the extension; on Windows and Linux this works when the
  file starts the app).

Plyfold unpacks the file into `<state_dir>/plugin-staging/<token>` and checks it as a user plugin before showing
anything. A package is refused when an entry would leave the folder (`..`, an absolute path) or is a link, when it
has more than 200 files or unpacks to more than 4 MB, or when its plugin does not load. Archive litter (`__MACOSX`,
`.DS_Store`) is skipped. The dialog shows the name, the version (and the version it replaces), the slash commands and,
for a provider, every host it sends requests to. Installing moves the folder into place, replacing a plugin with the
same id; cancelling deletes the staged copy.

## Official plugins

Official plugins live in [plyfold-plugins](https://github.com/Tettu0530/plyfold-plugins), apart from the app, so a
change in a provider's API does not need a Plyfold release. That repository is the source of truth: its
`registry.json` on `main` names each plugin's newest release, the package's address and its SHA-256, and the release
workflow writes it.

The Plugins screen reads that list when it opens and on Reload, and keeps the last copy for when the network is not
there. Discover shows every listed plugin as a card, with its picture, version and description, and a button to install
it, or to update an installed user plugin with the same id and an older version. The Installed tab offers the same
update. Nothing is downloaded or updated until the person presses the button.

- Only an entry whose package is that plugin's and version's own release in plyfold-plugins is listed. Others are left
  out, and a list in a newer `format` is refused with a request to update Plyfold.
- The package is downloaded over HTTPS (8 MB at most) and must match the SHA-256. It must also turn out to be the
  plugin and version that were asked for.
- It then takes the same path as a file: the checks above, and the dialog that shows what it adds.
- A plugin whose `schema` is newer than the app reads is listed, but cannot be installed.
- A card's picture is an SVG in the list (`thumbnail`, 32 KB at most). It is shown as an image, so nothing in it runs
  or loads other files. Without one, the card shows a puzzle piece.

Manual install, on the same screen, takes a `.plyfold-plugin` file dropped on it or chosen, and opens the plugin folder.

Removing a user plugin deletes its folder and the secrets saved for it. A folder that is a link loses only the link.

A development build reads the list from the file named by `PLYFOLD_PLUGIN_REGISTRY`, to try one before it is published.

## How a command runs

1. Typing `/` lists agent commands and plugin commands together, plugin ones marked with the plugin name.
2. Picking one behaves like any slash command: the hint and argument choices work the same way.
3. On send, Plyfold expands the template and sends the result as an ordinary user prompt. The agent never sees
   that a plugin was involved, and the transcript shows the expanded text.

Template variables are plain substitutions, not an expression language:

| Variable | Value |
| --- | --- |
| `{{args}}` | Everything typed after the command name |
| `{{cwd}}` | The session's folder |
| `{{branch}}` | The current branch, if any |
| `{{profile}}` | The session's profile name |

An unknown variable is an error shown at load time, not left in the text. Nothing in a template runs a command or
reads a file.

## Loading and reload

- Plugins are read on startup and when the person presses Reload on the Plugins screen.
- A broken plugin does not stop the others. Settings lists each plugin with its state: loaded, shadowed, needs
  approval, or invalid (with the reason).
- Reload is also how a plugin author tests changes: edit the folder, reload, type `/`.

## Where it fits in the code

- Rust, `plyfold-core`: a `plugins` module that discovers folders, validates manifests and paths, computes the
  trust hash, and exposes `list_plugins` and `expand_command`. Validation lives here so the frontend never reads
  plugin files itself. Provider requests (models and usage) are made here too, with the system `curl`, the key passed
  on stdin.
- Hooks: `plyfold-workflow` runs a handler (`run_hook`) and gates its calls by the declared permissions;
  `plyfold-core`'s `hooks` module finds a session's hooks, builds the event and answers the calls.
- Tauri: commands `list_plugins`, `reload_plugins`, `approve_plugin`, `set_plugin_hooks`, `expand_plugin_command`.
  Merging goes through `merge_checked`, which asks the `before_merge` hooks first.
- Frontend: `Slash.tsx` merges plugin commands into the list it already filters; the send path in `Composer.tsx`
  calls `expand_plugin_command` when the leading command is a plugin command.
- A Plugins screen, opened from the left edge of the window (list, reload, approve, open folder, remove, and the official plugins).
- i18n: all new strings in the eight supported languages.

## Later steps (not in this design)

Plugins grow by what Plyfold itself owns: comparison, verification, sessions, git and profiles. Prompts, skills and
MCP tools already have extension points in each agent CLI, so plugins do not duplicate them. Each step keeps the
earlier ones working and is gated by the manifest `schema`.

1. **Packaging (0.21, done).** `.plyfold-plugin` files and the plyfold-plugins repository; see Packages.
2. **Transforms (0.22; provider models and usage, and reports, done).** A small function that receives JSON and returns a fixed shape, run in the same QuickJS
   sandbox as workflows with no network, file or key access and with time and memory caps. Plyfold still makes
   every request, only to the declared URLs. Uses:
   - provider usage and model lists that need arithmetic (a share from amounts, a count against a limit, a reset
     time derived from the oldest use);
   - verification reports (JUnit XML, pytest, Jest, cargo test, ESLint JSON) read into the per-candidate results;
   - prices for models Plyfold does not know, so their cost can be shown;
   - an ordering for comparison candidates (for example: all checks pass, then the smallest change).
3. **Hooks (schema 3, done).** Handlers for turn end, before merge, session creation and comparison end, with
   declared permissions that are shown on install and kept to a few readable kinds: `git:read`, `checks:run`,
   `session:prompt`, `notify`. See Hooks.
4. **Integrations (schema 4 and 5).** Network access per host (`network:api.linear.app`) and keys Plyfold keeps;
   see Integrations. Schema 5 hooks post permission waits (`permission_request`), fill a pull request
   (`pr_create`) and show a branch's CI status (`branch_status`). Sources list a tracker's issues to start a
   session or a comparison from.
5. **Context readers (schema 6, done).** ACP reports how much of the context window is used, not what fills it. A
   reader names an agent, a slash command the agent answers without tokens (Claude Code's `/context`) and a transform.
   Plyfold sends the command in a turn kept out of the transcript and draws the rows under the context meter. Reading
   the answer lives in a plugin so a change to the agent's output is fixed without a release; if an adapter sends the
   breakdown itself one day, Plyfold uses that instead.
6. **Themes (schema 7, done).** Named sets of colors for Settings → Appearance. Only hex values for a fixed list of
   names are read, so a theme cannot bring CSS, load anything or move a control, and one whose text would be hard to
   read is refused: a permission request must stay legible. Only the user's own plugins add themes, as with providers.
7. **Views.** A side panel tab, a small status on a tab, annotations on diff lines (coverage, lint) and actions on a
   changed file. A plugin returns tables, cards and badges as data and Plyfold draws them with its own tokens.
   Free-form HTML, if ever needed, runs in an isolated frame that talks to Plyfold only through messages.

The public `plyfold.*` API starts small and is versioned, since a published API is hard to change.

## Open questions

- Should a command be able to declare `mode` or `model` hints for the session it runs in, or is that scope creep?
- Is per-content-hash approval too noisy for a repository whose plugin changes often?
- Should plugin prompts be allowed to include other files from the plugin folder (partials)?
