# Local plugins (design draft)

Status: draft, not implemented. Tracked in ROADMAP under "Future exploration".

## Goals

- Let a person add their own slash commands to Plyfold without changing the app.
- Keep the first version declarative: a plugin is files and a manifest, with no executable code.
- Make the format versioned from the start, so later versions can add capabilities without breaking old plugins.

## Non-goals (first version)

- Running plugin code (JS, WASM, or external commands).
- Distribution, a registry, or auto-update of plugins.
- Changing agent behavior, permissions, or the transcript.

Executable extensions come later, as a separate capability with its own permission model. The manifest
`schema` field and the `permissions` list (empty for now) exist so that step does not need a new format.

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
- `permissions`: must be empty in schema 1. A non-empty list is rejected, not ignored.
- `commands[].name`: same character set as `id`. Must not collide with a command the agent offers; on a collision
  the agent's command wins and the plugin's is listed as shadowed.
- `commands[].prompt`: path relative to the plugin folder, inside it (no `..`, no absolute paths, no symlinks
  leaving the folder). Markdown text.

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

- Plugins are read on startup and when the person presses "Reload plugins" in Settings.
- A broken plugin does not stop the others. Settings lists each plugin with its state: loaded, shadowed, needs
  approval, or invalid (with the reason).
- Reload is also how a plugin author tests changes: edit the folder, reload, type `/`.

## Where it fits in the code

- Rust, `plyfold-core`: a `plugins` module that discovers folders, validates manifests and paths, computes the
  trust hash, and exposes `list_plugins` and `expand_command`. Validation lives here so the frontend never reads
  plugin files itself.
- Tauri: commands `list_plugins`, `reload_plugins`, `approve_plugin`, `expand_plugin_command`.
- Frontend: `Slash.tsx` merges plugin commands into the list it already filters; the send path in `Composer.tsx`
  calls `expand_plugin_command` when the leading command is a plugin command.
- Settings: a Plugins section (list, reload, approve, open folder).
- i18n: all new strings in the eight supported languages.

## Later steps (not in this design)

1. A comparison-verification importer that reads a report file (for example JUnit XML) into the same shape as a
   verification result, so it appears on each candidate and its revision.
2. A table that a plugin can add to the comparison pane.
3. Executable extensions with declared permissions, and a distribution story.

## Open questions

- Should a command be able to declare `mode` or `model` hints for the session it runs in, or is that scope creep?
- Is per-content-hash approval too noisy for a repository whose plugin changes often?
- Should plugin prompts be allowed to include other files from the plugin folder (partials)?
