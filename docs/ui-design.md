# UI design (draft)

The UI was first drawn as mockups outside the repository; this document records the decisions they led to. macOS only, Tauri + React + TypeScript. We do not use the native Liquid Glass.
Visual and motion rules follow `.claude/skills/no-ai-slop-ui/SKILL.md`.

## Visual foundation

- shadcn/ui (Tailwind v4, Radix) tokens. The default theme is its neutral dark one; the others give the same tokens other values in `apps/desktop/src/themes.css`. Color is used only for state and diffs
- A new theme needs a block in `themes.css`, an entry in `src/lib/theme.ts`, `src-tauri/src/window_theme.rs` and `THEMES` in `crates/plyfold-host/src/commands/settings.rs`, and a name in every language. Tests check that no token is missing and that text keeps a contrast of 4.5:1. Plugins can add themes too ([plugin-guide.md](plugin-guide.md))
- Typefaces are Geist / Geist Mono. Numbers are monospaced
- For agent-specific components we use only AffectUI's free (MIT) ones (Tool Call Card, Code Block).
  Permission requests (Approval Card, Permission Request), the input (Run Controls) and usage (Usage Meter) are Pro, so we build our own
- Component kits aimed at landing pages (Ruixen, Pin UI, etc.) are not used in the app

## Motion

- Panes, menus and popovers open and close without spring or morph effects (the earlier liquid-glass motion was removed)
- The one thing that changes its shape is the phone's message box: a one-line pill until it is touched, then the full box
- With macOS "Reduce motion" enabled, remaining animations become a 150ms fade
- The glass texture (background blur) is only for floating layers (popovers, dialogs, permission requests)

## Screen skeleton

```
┌ Header: repository, ⌘K search, pane layout (1 / 2 / 4) ───────────────────────────────────────────────────┐
├ Sidebar ───────────────────┬ Pane ────────────────────────────────────────────────────┬ Pane ─────────────┤
│ Sessions (by repository)   │ Header: status, title, profile, branch, diff             │                   │
│  ● title, status, +/−      │ Conversation (message / thought / tool / diff / plan)    │ Permission card   │
│                            │ Input + setting toggles + usage                          │                   │
└────────────────────────────┴──────────────────────────────────────────────────────────┴───────────────────┘
```

- **Sessions come first; panes are views**. Closing a pane keeps the session, which can be reopened from the sidebar (arranging panes Herdr-style does not conflict with organizing history)
- A strip of icons at the left edge is always there. It switches between Home (the sidebar and the panes) and the other screens: repositories, Plyfold Remote, plugins, profiles and settings. They are equals, so none has a Back button. Search, past comparisons and the trash are there too
- The view tabs in the title bar belong to Home. On another screen none is marked, and a click goes Home to that view. So does anything that opens in a pane, except what an agent opens by itself
- The sidebar holds sessions only
- Each sidebar row shows its status (working, awaiting permission, unresponsive, idle, stopped, error) as both a colored dot and text

## Input (the best of Claude Code and OpenCode)

- **From Claude Code**: switch model / effort / mode on the spot from a row of controls inside the input's frame, under the text: attach and mode at the start, context, model with effort, and send at the end. In a narrow pane the labels give way first, then the mode and context; attach, model and send stay. ⇧⇥ cycles through modes. Effort levels are shown as words (Medium, High, Xhigh), the model in bold
  - Differences in naming between agents (`effort` / `reasoning_effort`) are absorbed by the ACP category (the engine's `set_by_category`)
  - Modes are also distinguished by color (bypassPermissions is reddish)
- **From OpenCode**: show context usage (a ring and its percentage in that row; used / limit in its details), and in the conversation the previous turn's ↑input ↓output, tok/s and cost, in monospaced numbers
  - While streaming, show "elapsed time" and "~estimated tok/s"; after the turn, the measured tok/s
- When the configured model differs from the model name returned by the API, show a warning in the pane header

## Permission requests

- Shown as a card inside the pane (and also in the sidebar and as a notification). Buttons: "Allow once", "Always allow", "Reject", "Stop"
- "Reject" means different things per agent (in Codex it also ends the turn). When it differs, the card says so in one line
- ⏎ for "Allow once", ⌘. for "Stop"

## Needs you

- An inbox button in the status bar lists everything waiting on the person across sessions: permission requests, agent questions, workflows waiting to be allowed, workflow questions (`plyfold.ask`), sessions that stopped with an error and comparison candidates whose checks failed. The button shows the count only when it is not zero
- Items are grouped by comparison or workflow, then by session. A simple choice is answered in place (allow once, always allow, deny; one option of a question; allow or decline a workflow); anything else opens the session at the request. "Allow all" answers a group's requests of one tool kind once each, after a confirmation that lists them
- The macOS Dock badge shows the same number. A turn that finishes well never adds to it and posts its notification without a sound; it only marks the session unread
- ⌘⇧I opens it (rebindable in Settings → Key bindings), ↑ ↓ move between items, ⏎ opens one
- The inbox keeps no state of its own besides failed checks set aside: it reads the session views, the workflow records, the session records and the comparison checks (`apps/desktop/src/state/inbox.ts`)

## Diffs

- Built from git (so they work even when the agent returns no diff). New untracked files are included
- A bottom strip for what to do with the worktree's work (open in editor, commit, PR, merge into main, discard)

## New session

- What to start is a row of tabs, then the message box, then one labelled row for each thing it needs: the profile
  (CLI × key), the repository, the workspace. A row shows what is set; the choices open from it
- Every kind of start uses the same rows. A comparison and an Ultra Workflow add their own; nothing else is on the screen
- The tabs and the message box keep their place when the rows change
- Config option choices are not known until the agent starts, so "the values last used with this profile" are shown as defaults

## Profiles

- Multiple profiles per agent (auth: CLI sign-in / official API key / custom provider (base URL + key))
- Keys live in the Keychain. Only the last 4 characters are shown
- A toggle for "use a dedicated config directory", with an explanation of what it means
- Connection check: configured model, responding model, time to first token, amount of added input

## Keyboard

⌘N new session, ⌘K search, ⌘⇧I Needs you, ⌘1–9 switch tabs in the focused pane, ⌘W close the active tab, ⇧⇥ cycle modes, ⌘. stop, ⏎ allow permission once, ⌘, profiles

## Open questions

- Pane layout: fixed slots (1 / 2 / 4) or free-form splitting
- Whether prompts entered mid-turn are queued for the next turn (the Claude adapter has `promptQueueing`)
- The concrete flow for worktree cleanup (merge, PR, discard)
