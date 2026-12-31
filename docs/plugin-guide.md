# Writing a Plyfold plugin

This guide walks through making a plugin, from a one-file slash command to a hook that talks to a service, and ends
with a reference of everything a plugin can declare and call. The design and its reasoning are in
[plugins.md](plugins.md); the working examples are in [examples/plugins](../examples/plugins).

Requires Plyfold 0.25 or later for everything below, 0.27 for a context breakdown (schema 6) and 0.29 for themes (schema 7). Each section names
the `schema` it needs.

## What a plugin is

A plugin is a folder with a `plugin.json` and the files it names. It can add:

| Part | What it does | Schema |
| --- | --- | --- |
| Commands | Slash commands that expand into a prompt | 1 |
| Providers | An API service that Claude Code, Codex or OpenCode can use with a base URL and a key | 1 |
| Transforms | Small functions that turn a provider's response into models or usage | 2 |
| Reports | Read a check's output (tests, lint) into counts and failures in Compare | 2 |
| Hooks | Run when something happens to a session: a turn ends, a merge starts, a pull request opens | 3 |
| Integrations | Let hooks reach declared hosts on the network, with keys Plyfold keeps | 4 |
| Sources | List items from a service (open issues) to start a session from | 5 |
| Context | Read what fills an agent's context window, shown under the context meter | 6 |
| Themes | Color themes for the whole app, in Settings → Appearance | 7 |

Plyfold never runs native code from a plugin. Commands, providers and themes are declarations only. Scripts (transforms,
reports, hooks, sources, context readers) are JavaScript run in a QuickJS sandbox with no files, timers or keys, and no network beyond
the hosts the plugin declares. What a plugin may do is shown to the person before it is installed.

## Set up

1. Open the Plugins screen (the puzzle icon at the left edge of the window), press Manual install, then Open folder. This is the
   user plugin folder (on macOS, `~/Library/Application Support/plyfold/plugins`).
2. Make a folder named after your plugin's id, for example `plugins/hello/`.
3. After each change, press Reload on the Plugins screen. Its Installed tab shows each plugin as loaded, shadowed, needs
   approval or invalid, with the reason when it is invalid.

A plugin can also live in a repository, at `<repo>/.plyfold/plugins/<id>/`. Plyfold asks once before loading it,
and asks again whenever its files change. A user plugin with the same id wins.

## Step 1: a slash command

`plugins/hello/plugin.json`:

```json
{
  "schema": 1,
  "id": "hello",
  "name": "Hello",
  "version": "0.1.0",
  "description": "Ask the agent to summarize the branch",
  "permissions": [],
  "commands": [
    {
      "name": "summarize",
      "description": "Summarize the work on this branch",
      "hint": "[focus]",
      "prompt": "prompts/summarize.md"
    }
  ]
}
```

`plugins/hello/prompts/summarize.md`:

```markdown
Summarize the changes on branch {{branch}} in {{cwd}}. Focus on: {{args}}
```

Reload, open a session and type `/summarize tests`. Plyfold replaces the variables and sends the text as an
ordinary prompt. The agent does not know a plugin was involved.

| Variable | Value |
| --- | --- |
| `{{args}}` | Everything typed after the command name |
| `{{cwd}}` | The session's folder |
| `{{branch}}` | The current branch, if any |
| `{{profile}}` | The session's profile name |

An unknown variable marks the plugin invalid at load time. If the agent already offers a command with the same name,
the agent's command wins and yours is listed as shadowed.

## Step 2: a provider

A provider lets a profile use an API service with a key. Plyfold sends requests only to the `https` URLs the
provider declares, and only with the key the person entered.

```json
{
  "schema": 1,
  "id": "example-api",
  "name": "Example API",
  "version": "0.1.0",
  "permissions": [],
  "providers": [
    {
      "id": "example-api",
      "name": "Example API",
      "icon": "icon.svg",
      "key": { "prefix": "ex_", "url": "https://example.dev/keys" },
      "endpoints": {
        "anthropic": "https://api.example.dev",
        "openai": "https://api.example.dev/v1"
      },
      "models": { "url": "https://api.example.dev/v1/models", "list": "/data", "id": "/id" },
      "usage": {
        "url": "https://api.example.dev/usage",
        "plan": "/plan",
        "windows": [{ "minutes": 300, "used_percent": "/used_5h", "resets_at": "/resets_5h" }]
      }
    }
  ]
}
```

- `endpoints.anthropic` serves Claude Code (Messages API). `endpoints.openai` serves Codex (Responses API) and
  OpenCode (Chat Completions). An agent whose family is missing cannot use the provider.
- `models` and `usage` are optional. Their fields are JSON Pointers into the response: `list` points at the array of
  models, and `id` and `efforts` are read from each entry.
- `used_percent` is 0 to 100. `resets_at` may be epoch seconds, epoch milliseconds or an RFC 3339 time.
- Requests send `Authorization: Bearer <key>`, time out after 15 seconds and read at most 1 MB.

To use it, create a profile, choose Custom provider and pick it. The base URL is filled in and locked, the model field
suggests the provider's models, and the status bar shows its usage windows.

The [OpenKodo plugin](https://github.com/Tettu0530/plyfold-plugins/tree/main/plugins/openkodo) is a complete
provider.

## Step 3: a transform

When pointers are not enough, `models` or `usage` can name a script instead (schema 2). Plyfold still makes the
request; the script only receives the parsed response.

```json
"usage": { "url": "https://api.example.dev/usage", "transform": "usage.js" }
```

```js
// usage.js
function transform(response) {
  return {
    plan: response.tier,
    windows: [{ minutes: 300, used_percent: (response.spent / response.cap) * 100, resets_at: response.reset }],
  };
}
```

| Transform | Returns |
| --- | --- |
| `models` | `[{ id, name?, efforts? }]` |
| `usage` | `{ plan?, windows: [{ minutes?, name?, used_percent, resets_at? }] }` |

Entries of another shape are skipped. A wrong top-level shape shows the usage as unavailable, with the reason.

## Step 4: a report

A report reads a check's output into counts and failures, shown beside the check in Compare (schema 2). The checks
themselves are set in the Repositories screen.

```json
"reports": [
  { "id": "cargo-test", "name": "cargo test", "commands": ["cargo test"], "files": [], "transform": "cargo-test.js" }
]
```

```js
function transform(input) {
  // input: { command, exit_code, output, files }
  let passed = 0, failed = 0;
  for (const m of input.output.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)) {
    passed += Number(m[1]);
    failed += Number(m[2]);
  }
  return { passed, failed };
}
```

- `commands` match the check as typed or by its start: `cargo test` matches `cargo test -p core`, not `cargo tests`.
  From Plyfold 0.30.1, a `cd <folder> &&` in front is skipped, so `cd web && npm test` matches `npm test`.
- `files` names up to 8 paths in the session's folder, such as a JUnit XML file. Each arrives as text, or `null` when
  it is missing, over 1 MB or outside the folder.
- Return `{ passed, failed, skipped?, failures?: [{ name, message?, file?, line? }] }`. A report never changes
  whether the check passed.

See [examples/plugins/cargo-test-report](../examples/plugins/cargo-test-report).

## Step 5: a hook

A hook runs when something happens to a session (schema 3). Declare the events and the permissions:

```json
{
  "schema": 3,
  "id": "lint-after-turn",
  "name": "Lint after a turn",
  "version": "0.1.0",
  "permissions": ["git:read", "checks:run", "session:prompt"],
  "hooks": [{ "on": "turn_end", "script": "turn-end.js" }]
}
```

```js
// turn-end.js
async function handle(event) {
  const files = await plyfold.git.changedFiles();
  if (files.length === 0) return;
  const lint = (await plyfold.checks.commands()).find((c) => c.includes("lint"));
  if (!lint) return;
  const result = await plyfold.checks.run(lint);
  if (result.status === "passed") return;
  await plyfold.session.prompt(`\`${lint}\` reports problems after your changes. Fix them:\n\n${result.output.slice(-6000)}`);
}
```

- The script declares `function handle(event)`, which may be `async`. One script may handle several events; read
  `event.on` to tell them apart.
- A call the plugin has not declared a permission for throws, and never reaches Plyfold.
- A hook that throws or runs past a limit shows a warning in the session and stops nothing.
- A turn started by `plyfold.session.prompt` runs no `turn_end` hooks, so a hook cannot loop.
- The Plugins screen can turn off a plugin's hooks without removing it.

The events, what each adds to `event`, and what a hook may return are listed in the reference below.

## Step 6: reach a service

A hook or source can call a service on the network (schema 4). Declare each host, and the secrets the person enters:

```json
{
  "schema": 4,
  "id": "slack-on-turn-end",
  "name": "Slack on turn end",
  "version": "0.1.0",
  "permissions": ["git:read", "network:hooks.slack.com"],
  "secrets": [{ "name": "webhook_url", "label": "Incoming webhook URL", "url": "https://api.slack.com/messaging/webhooks" }],
  "hooks": [{ "on": "turn_end", "script": "turn-end.js" }]
}
```

```js
async function handle(event) {
  const res = await plyfold.fetch("{{secret:webhook_url}}", {
    method: "POST",
    body: { text: `${event.session.title} finished a turn.` },
  });
  if (!res.ok) throw new Error(`Slack answered ${res.status}`);
}
```

- Write a secret as `{{secret:name}}` in the URL, a header value or the body. Plyfold fills it in after the script
  hands over the request, so the script never sees the value. A secret value that comes back in a response is
  replaced with `[secret]`.
- The request is sent only when the URL, once filled in, is `https` on a declared host.
- The person enters secrets on the Plugins screen. They are kept in the OS credential store: the macOS Keychain, the Windows Credential Manager or the Secret Service on Linux.

## Step 7: a source

A source lists items, such as a tracker's open issues, in the new session draft under From an issue (schema 5).
Picking one fills the prompt with its title, text and link.

```json
{
  "schema": 5,
  "id": "github-issues",
  "name": "GitHub issues",
  "version": "0.1.0",
  "permissions": ["network:api.github.com"],
  "secrets": [{ "name": "repo", "label": "Repository (owner/name)" }, { "name": "token", "label": "Token" }],
  "sources": [{ "id": "issues", "name": "GitHub issues", "script": "issues.js" }]
}
```

```js
async function handle(event) {
  // event: { on: "source", source, query }
  const words = (event.query || "").trim();
  const q = `repo:{{secret:repo}}+is:issue+is:open${words ? `+${encodeURIComponent(words)}` : ""}`;
  const res = await plyfold.fetch(`https://api.github.com/search/issues?q=${q}&per_page=30`, {
    headers: { Accept: "application/vnd.github+json", Authorization: "Bearer {{secret:token}}", "User-Agent": "plyfold" },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return (res.json?.items ?? []).map((i) => ({ id: `#${i.number}`, title: i.title, url: i.html_url, body: i.body ?? "" }));
}
```

A source is about no session, so `plyfold.fetch` is the only call it may make.

## Step 8: a context breakdown

ACP reports how much of the context window a session uses, not what fills it. A context reader fills that gap for
one agent (schema 6): when the person presses Show breakdown under the context meter, Plyfold sends the reader's
command to the agent in a turn kept out of the transcript and the usage numbers, and the transform reads the answer.

```json
"context": [{ "agents": ["claude"], "command": "/context", "transform": "context.js" }]
```

```js
function transform(input) {
  // input: { command, output }, output being the agent's whole answer as text
  return {
    used: 45000,
    size: 400000,
    rows: [
      { id: "system_prompt", name: "System prompt", kind: "used", tokens: 2700 },
      { id: "free_space", name: "Free space", kind: "free", tokens: 322000 },
    ],
  };
}
```

- `agents` names agents as profiles do (`claude`, `codex`). The first loaded plugin that names a session's agent
  reads it; Show breakdown appears only then.
- `command` is one slash command the agent answers by itself, without using tokens, such as Claude Code's
  `/context`. It is refused while a turn runs, and gives up after 30 seconds.
- Each row has a `name`, `tokens` and a `kind`: `used`, `free` or `buffer` (space the agent keeps for compaction).
  Rows of another kind are left out, as are rows past the 32nd. `used` and `size` are optional.
- An `id` Plyfold knows names the row in the window's language: `system_prompt`, `system_tools`, `mcp_tools`,
  `mcp_instructions`, `custom_agents`, `memory_files`, `skills`, `messages`, `free_space`, `autocompact_buffer`,
  `compact_buffer`. Other rows show their `name`.

See [examples/plugins/claude-context](../examples/plugins/claude-context), which reads Claude Code's `/context`.

## Step 9: a theme

A theme gives the app its colors (schema 7). It is only a list of colors, and appears in Settings → Appearance next to
Plyfold's own:

```json
{
  "schema": 7,
  "id": "vivid-themes",
  "name": "Vivid themes",
  "version": "0.1.0",
  "themes": [
    {
      "id": "aubergine",
      "name": "Aubergine",
      "scheme": "dark",
      "colors": {
        "background": "#1c1024",
        "foreground": "#f6ecfb",
        "card": "#28182f",
        "muted": "#3b2547",
        "muted_foreground": "#bda6c9"
      }
    }
  ]
}
```

- `scheme` is `dark` or `light`. It decides the window frame, how artifact pages are shown, and the colors Plyfold
  fills in.
- The five colors above are required; the rest follow from them, or from Plyfold's own dark or light theme. See
  [Theme colors](#theme-colors) for all of them.
- Colors are written `#rrggbb`. `border` and `input` may be see-through: `#rrggbbaa`.
- Text has to stay readable, so a permission request or an error can never be hidden by a theme. Plyfold refuses a
  theme whose `foreground` has a contrast below 4.5 on any surface, or another text color below 3, and names the pair.
- Only plugins you installed add themes. A repository's plugin cannot change how the app looks.

While you try colors, edit `plugin.json` in the plugin folder and press Reload on the Plugins screen: the app takes the
new colors at once if the theme is the one in use. See [examples/plugins/vivid-themes](../examples/plugins/vivid-themes).

## Share it

A `.plyfold-plugin` file is a zip of the plugin folder. From inside the folder:

```sh
zip -r ../hello-0.1.0.plyfold-plugin .
```

The person installs it with Manual install on the Plugins screen, by dropping it on the window, or by opening it.
Before anything is added, Plyfold shows the name, the version, the commands, the hooks and permissions in plain words,
and every host the plugin can reach.

A package is refused when it has more than 200 files, unpacks to more than 4 MB, contains a link or a path leaving
the folder, or holds a plugin that does not load.

Official plugins are released from [plyfold-plugins](https://github.com/Tettu0530/plyfold-plugins), which has a
checker (`node scripts/check.mjs`) and a packer (`scripts/pack.sh <id>`). Pull requests are welcome.

## Reference

### Manifest

| Field | Rule |
| --- | --- |
| `schema` | 1 to 7. Plyfold refuses a schema newer than it understands, and says so |
| `id` | Lowercase letters, digits and hyphens. Unique within a scope |
| `name`, `version`, `description` | Shown in Settings and the install dialog |
| `permissions` | Empty before schema 3. An unknown kind is rejected, not ignored |
| `commands[]` | `name` (same characters as `id`), `description`, `hint`, `prompt` (a Markdown file) |
| `providers[]` | `id`, `name`, `icon`, `key { prefix, url }`, `endpoints { anthropic?, openai? }`, `models?`, `usage?` |
| `reports[]` | `id`, `name`, `commands`, `files`, `transform` (schema 2) |
| `hooks[]` | `on`, `script` (schema 3) |
| `secrets[]` | `name` (lowercase letters, digits, underscores), `label`, `url?`. Needs a `network:` permission (schema 4) |
| `sources[]` | `id`, `name` (up to 80 characters), `script`. At most 8 (schema 5) |
| `context[]` | `agents` (1 to 8 agent names), `command` (one slash command), `transform`. At most 8 (schema 6) |
| `themes[]` | `id`, `name` (up to 40 characters), `scheme` (`dark` or `light`), `colors`. At most 16 (schema 7) |

Every path is relative to the plugin folder and stays inside it: no `..`, no absolute paths, no links leading out.

### Theme colors

| Color | Used for | When left out |
| --- | --- | --- |
| `background`, `foreground` | The window and its text | Required |
| `card` | Cards and other raised surfaces | Required |
| `muted`, `muted_foreground` | Emphasized surfaces, and secondary text | Required |
| `popover`, `sidebar` | Menus and dialogs; the sidebar, title bar and status bar | `card` |
| `border`, `input` | Lines; outlines of inputs | `foreground` at 15% and 25% |
| `primary`, `primary_foreground` | The main button and its label | `foreground`, `background` |
| `hover`, `focus` | The surface under the pointer; the focus ring | `muted`, `muted_foreground` |
| `terminal` | The terminal's background | `background` |
| `command` | A slash command in the input | Plyfold's own |
| `working`, `permission`, `stalled`, `error` | A session's state, and added and removed lines | Plyfold's own |
| `syntax_keyword`, `syntax_string`, `syntax_constant` | Code | Plyfold's own |
| `syntax_function`, `syntax_parameter` | Code | `foreground` |
| `syntax_comment`, `syntax_punctuation` | Code | `muted_foreground` |

Keep `working` green, `permission` yellow, `stalled` orange and `error` red: people read a session's state by them.

### Events

Every event carries `on` and `session`:

```json
{
  "on": "turn_end",
  "session": { "id": "s1a2…", "title": "Fix the parser", "profile": "claude", "agent": "claude",
               "branch": "plyfold/s1a2…", "repo": "plyfold" },
  "stop_reason": "end_turn"
}
```

No paths are passed: `repo` is the repository folder's name.

| `on` | When | Adds | May return |
| --- | --- | --- | --- |
| `turn_end` | A turn ended without an error | `stop_reason` | — |
| `session_created` | A session was created | — | — |
| `before_merge` | The session's branch is about to be merged | `target` (the branch it goes into) | `{ block: "reason" }` refuses the merge |
| `compare_end` | A comparison ended; runs on the taken run's session | `comparison: { title, taken, runs: [{ session, profile, branch, files, added, removed, checks: [{ command, status }] }] }` | — |
| `permission_request` | The agent asks to use a tool (schema 5) | `tool: { title, kind, subagent }` | — |
| `pr_create` | A pull request is about to be opened (schema 5) | `target` | `{ title?, body? }`; the first plugin that answers is used |
| `branch_status` | The Git pane reads the branch's status (schema 5) | — | `{ state, label, url? }` |

- `pr_create`: a title is cut at 256 characters and a body at 60 KB.
- `branch_status`: `state` is `pass`, `fail`, `pending` or `neutral`. `label` is up to 120 characters. `url` must start
  with `https://` and opens from the row. Answers are kept for 60 seconds; refreshing the pane asks again. A failure
  shows in the row instead of the session.
- A source is called with `{ on: "source", source, query }`, where `query` is what the person typed (up to 200
  characters, empty at first). It returns `[{ id, title, url?, body? }]`. `url` must start with `https://` and `body`
  is cut at 16 KB. At most 100 items are read.

### The `plyfold` object

| Call | Permission | Returns |
| --- | --- | --- |
| `plyfold.git.changedFiles()` | `git:read` | `[{ path, added, removed, untracked, binary }]`, the session's changes since its base |
| `plyfold.git.diffStat()` | `git:read` | `{ files, added, removed }` |
| `plyfold.checks.commands()` | `checks:run` | The repository's checks (the Repositories screen) |
| `plyfold.checks.run(command)` | `checks:run` | `{ command, status, exit_code, output, truncated, duration_ms }`; `status` is `passed`, `failed` or `timeout` |
| `plyfold.session.prompt(text)` | `session:prompt` | Sends a message to the session |
| `plyfold.notify(title, body)` | `notify` | Posts a system notification about the session |
| `plyfold.fetch(url, { method?, headers?, body? })` | `network:<host>` | `{ status, ok, text, json }` |

- `checks.run` runs only a command listed in the repository's checks, in the session's folder. At most two run at
  once across all hooks. Each stops after 10 minutes, and `output` is the last 32 KB.
- `fetch`: `method` is GET (the default), POST, PUT, PATCH or DELETE. A `body` that is not a string is sent as JSON.
  HTTPS only, no redirects, 15 seconds per request, 256 KB sent, 1 MB read, 20 requests per run.
- `network:<host>` names one public DNS name in lowercase: no scheme, port, path, wildcard, IP address or local name.
  Declare one permission per host.
- Transforms, reports and context readers have no `plyfold` object at all.

### Limits

| | Transform, report, context | Hook | Source |
| --- | --- | --- | --- |
| Script size | 64 KB | 64 KB | 64 KB |
| Compute at a time | 2 s | 2 s | 2 s |
| Memory | 32 MB | 32 MB | 32 MB |
| Whole run, waiting included | — | 15 min | 30 s |
| Input | 2 MB | — | — |
| Output | 512 KB | — | 100 items |

There is no `console`, no timers and no `require` or `import`. To see what a script does, throw an `Error` with the
value you want to check: a hook shows it as a warning in the session, and a provider's transform shows it as the
reason its usage is unavailable. A report that throws leaves the check as it was and shows nothing, so test a report's
transform with Node first: it is plain JavaScript and needs nothing from Plyfold.

## Troubleshooting

| What you see | Likely cause |
| --- | --- |
| The plugin is invalid | The reason is shown on the Plugins screen: an unknown field or variable, a bad path, a schema too new |
| A command does not appear | The agent offers a command with the same name (shadowed), or the plugin is not reloaded |
| A call throws "needs the … permission" | The permission is not declared in `plugin.json` |
| A source throws "has no session to use …" | A source may only call `plyfold.fetch` |
| `fetch` throws "not one of the hosts this plugin declares" | Add `network:<host>` for that host, or check the URL is `https` with no redirect |
| `fetch` throws "the secret … is not set" | Enter it on the Plugins screen |
| A repository plugin does nothing | It needs approval: on the Plugins screen, or the prompt when the repository opens |
| A hook never runs | Its hooks are turned off on the Plugins screen, or the turn was started by a hook |
