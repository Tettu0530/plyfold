# Changelog

All notable changes to Plyfold are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org). While the version starts with 0, any release may change `config.toml`, `settings.json` or the database.

## [Unreleased]

## [0.36.0] - 2027-01-02

Long commands that are no longer taken for a stall or stopped after two hours, conversations as Markdown files, and clearer Japanese texts.

### Added

- Settings → Sessions → Longest time for a command: how long Claude Code may let one command run, 24 hours unless you change it. Claude Code alone stops a background command after two hours at most, and other commands after ten minutes. The agent still chooses the time for each command. A `BASH_MAX_TIMEOUT_MS` of your own stays as it is.
- A running command can be moved to the background with a button on its row, so the agent can carry on. The button appears only when the agent supports this, which no released version of Claude Code's adapter does yet.
- A session's conversation can be exported as a Markdown file from its right-click menu. The output of tools and commands is left out unless you choose to include it, as it can contain secrets.

### Changed

- The Japanese texts of the app, the server and the command line use established technical terms, and the same term for the same thing everywhere.

### Fixed

- A web address directly followed by full-width punctuation, or in bold and directly followed by Japanese or Chinese text, ends where it should. The text after it is no longer part of the link, and the bold is kept.
- A session is no longer marked as stalled while a command or another tool runs, however long it takes. The time set for it counts only when the agent itself is silent.
- Setting a limit again after "No limit" for stalled sessions brings back the time that was set before, not two minutes.

## [0.35.1] - 2027-01-01

Full paths in `/cd`, colored blocks for what a message names with `@`, and a round of fixes.

### Changed

- What a message names with `@` is a block with an icon, in the color of its kind, instead of underlined text: sessions, profiles and computers, and now files and skills too, both while writing and in sent messages.
- While a conversation is being read, which takes a while for a long one on a linked computer, the session says so with a spinner instead of "No messages". When it cannot be read, it says that and offers to try again.

### Fixed

- `/cd` takes full Windows paths such as `D:\work\app`, paths pasted in quotes or with escaped spaces, `~` alone and `/`, instead of looking for them in the session's folder. On a linked computer, it suggests that computer's folders.
- The access chosen for one workflow is no longer carried over to the next one that waits for approval.
- A session whose agent exits in the middle of a turn stays marked as an error instead of idle.
- Handing a session over is refused before anything is closed when another running session uses the same folder. The session and its side chat stay open, and no handover note is asked for.
- A session marked as stalled whose turn then ends can be suspended and restarted again.
- Switching to a mode that asks less no longer shows a session as working while a question of its agent is still unanswered.
- A session whose Git, files, changes, terminal or other side tab is open stays in the sidebar, also when suspended sessions or its project are hidden. Bringing such a tab of a linked computer to the front switches the sidebar to that computer.
- On Windows, folder suggestions find the home folder for `~`, and take `~\`.
- A conversation with an attachment whose address is malformed is restored instead of failing.
- Links whose scheme is in capital letters, such as `HTTPS://`, open.
- A comment on a line that the diff does not contain no longer covers or quotes other lines.
- Names and deleted files are read correctly from a diff with Windows line endings.
- On Linux, a file changed in the very instant its worktree was made, without changing its size, is no longer left out of a snapshot of that worktree.

## [0.35.0] - 2027-01-01

Projects you can arrange, one button for a session's side panel, and models chosen without starting the CLI.

### Added

- Create a new project from the sidebar, the folder picker or the search: give it a name and a location, and Plyfold makes the folder with a git repository in it and opens a new session there.
- Arrange the projects in the sidebar: right-click one to start a session in it, rename it, move it up or down, or hide it. A hidden project still shows its sessions that are open, at work or unread, and comes back from the list options. Which projects are folded is remembered.
- For a custom provider, a profile's models are listed by asking the provider itself, so one can be chosen before the CLI has ever started. When an agent with a custom provider cannot start, or the model is refused, another model can be chosen right there; it is saved to the profile and the agent starts again.
- `@` also names a skill, from the repository, your home folder or a Claude Code plugin. Its `SKILL.md` goes with the message, so it works with every agent.

### Changed

- The changes and Git of a session are tabs of its side panel, next to its subagents and files. The ⋯ menu and the buttons for changes and subagents are gone from the session's header; one button opens the panel. A button in the panel opens either tab in a pane.
- A side chat answers from the conversation it was forked from and nothing else. It reads no files and runs no commands: Claude Code, Codex and OpenCode start it without those tools, every agent is told so, and whatever it still asks for is declined.
- When a side chat was forked is shown in hours and days too, not only in minutes.
- Queued follow-ups are sent as separate messages, one after the other, instead of joined into one. During a turn they go in one by one at a break, where the agent takes input then; otherwise the next one goes when the turn of the one before has ended.
- With linked computers, the sidebar shows one computer at a time, switched in a menu at its top, instead of a section for each. The menu marks a computer where something waits or is unread. New sessions start on the computer shown, and the list follows when a session of another computer is brought to the front.
- Double-clicking a project in the sidebar no longer renames it, so opening and closing it quickly is safe. Use the pencil or the right-click menu.
- A project in the sidebar is as large as a compact session, opens and closes with a short slide, and has lines to its sessions.
- The time after which a silent agent is marked as stalled can be any number of minutes, or no limit at all.
- A new session says when an agent's models are being read, and when they could not be. A button in the model menu reads them again.
- The model button shows a spinner while the agent changes its model or effort.
- The sidebar marks a session only while its subagents work or wait for permission, without a number.
- In a session's right-click menu, what acts on its agent (stop, suspend, restart, run again) is a group of its own.
- A delegated or workflow session without full access can run commands that only read, such as `git log`, `grep` and `cat`, inside its folder. Anything else is still declined.
- The built-in Open Artifact is updated from 0.20.0 to 0.23.0, where it was renamed Open Artifacts. Artifacts made before stay where they are, and links to them in older conversations still open.
- Open Artifacts 0.23 can upload an artifact to a share service on the web. In Plyfold that is off.

### Fixed

- The button to the end of a conversation no longer stays, doing nothing, when the whole conversation fits.
- An OpenCode profile with a custom provider is recognized as one.
- Saving a profile whose key was written by hand without a base URL keeps that key, its model and its config directory. A profile with both an official and a custom key keeps both.
- A session started by an agent or a workflow no longer shows up in the sidebar for a moment, or stays there. It belongs to the session that asked for it from the start.
- Merging a session while a merge or rebase is unfinished in the original repository is refused, and what you started there stays as it is. It could be discarded before.
- A connection test that ran out of time no longer leaves its agent running.
- On Linux, the D-Bus library is updated to versions that fix a deadlock (RUSTSEC-2026-0752).

## [0.34.0] - 2026-12-30

### Added

- `plyfold server` runs Plyfold without a window, on Linux or macOS, for phones and linked computers. Pairing and approving are done in its terminal, and `plyfold server repo add` offers a folder to phones. `install.sh` installs it on Linux (x64 and ARM64) and `plyfold server install` starts it with the machine ([docs/server.md](docs/server.md)).
- A phone and a linked computer show the setup commands of a repository that wait to be allowed. A phone allows them for one time.
- The Git pane lists what is open on a session's pull request: failed checks with the end of the failed step's log (GitHub Actions), unresolved review comments, and the conversation. Resolved comments are folded. Pick any of them and put them in the message box, where you edit the text before you send it. What others wrote is quoted with its author, and the agent is told that it is no instruction from you ([docs/pull-requests.md](docs/pull-requests.md)).
- A notification when the checks of an open session's pull request end, or when it gets a review.
- Link a pull request to a session by number or URL when its branch is another one.

### Changed

- Only one Plyfold at a time can use a state directory. A second one says so and quits.

### Fixed

- Text put into the message box from elsewhere no longer goes in a second time when the box is shown again.

### Security

- On Linux, the libraries that speak to the desktop (zbus, zvariant) are updated. Other programs on the same computer could cut the app off from it or use up its memory.

## [0.33.2] - 2026-12-29

### Changed

- A session an agent asks for (delegated work, workflow tasks) starts from the commit the asking session has checked out, so what the agent committed before is there. It used to start from the default start branch. Uncommitted changes are not carried over ([docs/workflows.md](docs/workflows.md)).
- Before a worktree is deleted, from the trash, the clean-up list or the Git pane, Plyfold says how many uncommitted files go with it.
- A Codex or OpenCode profile can set a model and keep using your existing config directory. Profiles offers a config directory and a model only for agents that take one.
- The plugin screen lists everything a plugin adds, before and after you install it.
- When a plugin may set the title or body of a pull request, the form for a comparison says so.
- Chinese and Japanese texts use one word for each thing throughout.

### Fixed

- An Ultra Workflow starts from the branch chosen on the start screen.
- A queued task keeps its start branch, attachments, model and mode.
- The Git pane no longer says there is no pull request when it could not look, for example because `gh` is not signed in.
- A comparison's verdict marks the right candidate when several use the same profile.
- Switch mode in the search card switches the mode.
- When a plugin cannot read its provider's usage limits, the reason is shown.
- The title of a pull request and the label of a branch set by a plugin may be 256 and 120 characters long in every language. They were cut by bytes, which left about a third of that in Japanese or Chinese.
- The notice shown while an agent starts, the names of the file manager and the credential store, and the way to install `gh` follow your language and OS.

## [0.33.1] - 2026-12-29

### Security

- Linking two computers: each side now proves that it knows the code before anything that gives access is sent, and the code itself is no longer sent. Only computers in the same tailnet can be linked. Both need this version or later; computers that are linked already stay linked.
- Trust in a repository now goes with its git directory. When another one lies in its place, Plyfold looks at what it brings again and asks if it names programs. This also covers sessions that work directly in the folder, without a worktree.
- Plyfold asks before it uses a repository whose git settings are a link to another place or lie among its own files, since those can change with a pull.
- An agent that wants to delegate with full access is asked about unless you chose a mode that never asks in Plyfold. The mode an agent reports by itself no longer counts, so after reopening a session you may be asked again.
- The build checks that the bundled Open Artifact is exactly the published package.
- `plyfold-probe` reads `probe.local.toml` only with `--local`, and regrades only from the private folder a run of this version made.
- Pages in the browser pane have no way to any of the app's commands. Only the app's own page does.

## [0.33.0] - 2026-12-28

### Added

- Start a session from GitHub. The GitHub button in a new session's folder picker lists your repositories and the open issues, pull requests and branches of the one you choose, starting with the repository you are in. Or paste a link to any of them in the picker. Plyfold clones the repository (or uses the clone that is already on this computer), and sets the session to start from it. An issue's text goes into the message box, for you to read before sending.
- Clones go to `~/Plyfold/<owner>/<repository>`. Repositories → All repositories changes the folder. When a lock file tells how dependencies are installed, Plyfold offers the command for each new worktree, and runs it only if you add it. See [docs/repository-setup.md](docs/repository-setup.md#starting-from-a-github-link).
- Attach files and images to an Ultra Workflow, with its goal or when you carry it on: paste them, drop them or name them with `@`. Plyfold keeps a copy as they were at that moment, and the orchestrator passes them to the tasks that need them.
- Reply to a message, yours or the agent's: select a part of it and press Reply, or use the reply button below it for all of it. The quote goes to the agent with what you write, and touching it later goes back to where it was said. On a phone too.
- An access level above full access for workflows: Unrestricted. Sessions then also edit files outside their worktree without asking. Only you can choose it, after a warning; an agent that asks for it is refused, and a phone cannot raise a workflow to it.
- A third access level for phones: Full access. The changes page then also commits, pushes, pulls, creates pull requests and merges, and asks before each. Plyfold warns you before you give it. The other two are now called Read-only and Read and write, and phones you paired keep what they had.

### Changed

- The phone page is rebuilt to work like an app of its own ([docs/remote.md](docs/remote.md)):
  - Three tabs: Home with what waits for you and what is working, all sessions, and settings. Screens slide in and keep their place, and the page opens at once with the last list while it connects.
  - Rename, pin and trash sessions by pulling or holding a row, with undo. Restore them from the trash.
  - Start without a folder, or choose the workspace and the branch to start from.
  - Comment on lines of a diff and send the comments to the agent together. Diffs have syntax colors.
  - Open photos full screen and zoom, share text, and reuse a message you sent.
  - The message box is one line until you touch it, with a button to add something and one to send. It then grows into the full box.
  - See the usage of each profile, choose the language, and have the text follow the size set on an iPhone.
- Repositories and Plyfold Remote are screens of their own, opened from the icons at the left edge or from search, and no longer sections of Settings. Repositories lists them beside the settings of the one you pick. What goes for all of them, the folder for clones and the worktrees to clean up, is under All repositories. The shared MCP servers stay in Settings, under MCP.
- The main screen, with the sidebar and the panes, is now Home, the first icon at the left edge. The icons switch between Home, repositories, Plyfold Remote, plugins, profiles and settings, so those screens no longer have a Back button. Esc still goes Home, now in full screen too. Picking a view in the title bar, or anything that opens in a pane, goes Home as well. Shortcuts for the panes, such as ⌘W, no longer act on them while another screen is open.
- Settings → Keyboard is now called Key bindings.
- Settings → Info no longer lists how each agent is started. Profiles shows it, and changes it.
- Plyfold Remote guides you through setting up and adding devices. It lists this computer, your phones and your computers, each with its own page: what a phone may do, when it last connected, whether a computer is connected, and a button to start a session there. Setting up and adding a phone go step by step, and the pairing code shows how long it is still good. A dot on the icon tells you that a device waits for your approval.
- An Ultra Workflow has a row of its own in the sidebar, with its state and how many of its tasks are done, in place of the session that was started for it. Its menu renames, pins, stops and deletes it, and opens that session's conversation. One asked for in an ongoing session is listed below that session.
- An Ultra Workflow you start yourself runs at once, with the limits you set on the start screen. One that an agent asks for still waits for you to allow it.
- An Ultra Workflow can be carried on after it ends. Write a change or more work below its result, and the same orchestrator goes on with the plan and what was built. One that failed or was stopped resumes from where it was. The limits you allowed stay, and count anew.
- The new session screen is laid out anew. What to start is a row of tabs, the message box is in the middle, and below it are labelled rows for the profile, the repository and the workspace, each showing what is set and opening when you click it. A comparison, an Ultra Workflow and a session to continue use the same rows, and the sessions you can continue are listed right on the screen.
- The hints in empty fields are rewritten: they say what to write, searches name what they search, and examples are marked as examples.
- An Ultra Workflow opens in a tab of its own, built around its plan. The tasks stand in a map in the order they can run, with lines for what each waits on. Questions to you, the goal and the result are above the map. A side column, which you can close, has the limits and usage, or the conversation of the task or orchestrator you select.
- A session started with `delegate` edits files in its own worktree but runs no commands unless the agent asks for full access. Tests and builds need full access.
- Before a delegated session starts with full access, Plyfold asks you once for each call, on the computer and on a linked phone. It does not ask when the session already runs commands without asking, or when the repository's settings allow commands. If you decline or do not answer in time, nothing starts and the agent is told.
- Long conversations, Ultra Workflow tabs and the phone page respond faster, and the phone page has less to load when it opens.
- Codex's `agent-full-access` mode now also allows the requests that were already waiting when you switch to it, as other modes that never ask do.

### Fixed

- The orchestrator of an Ultra Workflow has its tools with agents that list tools while they start, such as Claude Code. Without them it could not plan or finish. Sessions of other workflows get their shared-state tools the same way.
- In the folder, GitHub, profile and branch pickers, and in the notification lists, only the list scrolls: the heading and the search field stay in view. Where little room is left below, they open upward.
- Stopping a workflow just as it ends no longer shows an error.
- A permission you allow always disappears before the agent's turn ends, also when the agent finishes at once.
- While an Ultra Workflow starts, its tab shows the goal and limits instead of an empty conversation. If it cannot start, the goal and settings are kept.

### Security

- A session that starts from a pull request of a fork shows the setup commands and asks before it runs them on that pull request's files, each time and also when they are allowed for the repository. Such a pull request can come from anyone, and commands like `npm ci` run what its files say. See [docs/repository-setup.md](docs/repository-setup.md#allowing-the-setup-commands).
- A workflow's session that goes on from the work of another one is set up only when one of the two may run commands.
- Files copied into a new worktree, and long prompts written there, stay in it: a link in the branch that leads elsewhere is not followed, and the session says which file was not copied.
- A workflow's or delegated session that may run no commands writes messages only to the session it works for, to others started for the same one that run none either, and to one that wrote to it or that you name with `@`.
- A push sends the current branch under its own full name, whatever characters the name has.
- `origin/main` as a start branch always means the remote's branch. A local branch of the same name does not take its place.
- On a phone, a permission shows a change to a file also when the agent's request only names the file, and the description of a tool that is not a command.
- `.plyfold.yaml` and `.worktreeinclude` are read only when they are regular files of at most 1 MB.
- Git in a session's worktree uses the Git directory that was checked, whatever the worktree's `.git` says afterwards.
- A saved workflow whose limits cannot be read is treated as read-only.
- Building the app checks the bundled Node.js and Open Artifact files by their contents every time, and reads Open Artifact's texts as data.
- `plyfold-probe` regrades only the folders of the run itself, and says which overlay file it uses.

## [0.32.1] - 2026-12-27

### Added

- Plyfold asks before it uses a repository whose own Git settings or hooks run programs on your computer, as one that came with its `.git` in an archive may. The dialog lists what was found, and until you trust the repository Plyfold runs none of it. You are asked once per repository, and not about those that already have sessions. Phones, agents and workflows cannot trust a repository. See [docs/repository-setup.md](docs/repository-setup.md#trusting-a-repository).

### Security

- A computer you add gets access to this one only after it accepted the code and the link is saved. One left over from a link that was never finished is removed when Plyfold starts.
- Showing a file's changes no longer runs text conversion programs named in the repository's Git settings, as was already so for other diffs.
- Combining candidates and going back to an earlier turn check the worktree before git runs in it.
- SECURITY.md says which versions get fixes and what to include in a report.

## [0.32.0] - 2026-12-27

### Added

- Computer to computer (beta): link two of your computers in Settings → Connections, and each shows the other's sessions in its sidebar. They open in the same panes as your own, with files, Git and terminals, and you can start new ones there. One approval links both ways, over your own network, and linked computers can do everything on each other. Both need the same version of Plyfold. See [docs/remote.md](docs/remote.md).
- Adding a computer goes step by step: choose it from those in your tailnet, enter the code it shows, and approve it there.
- Name a linked computer with `@`, such as `@mac-studio`, and your agent hands it work there. The profile called as your session's own does it there, else one with the same agent. Another can be named as in `@mac-studio-Codex`. The answer comes back to your session. Work goes to another computer only when you name it, once for each mention.
- A phone or computer that waits for approval is in the notifications, and can be approved or refused there. So is the answer to a computer you added.
- Give a paired phone or a linked computer a name of your own, in Settings or from the computer's menu in the sidebar.

### Fixed

- A message sent from one place shows at once wherever else the session is open.

## [0.31.0] - 2026-12-26

### Added

- One phone, several computers: add more under Settings on the phone, without another icon on the Home Screen. Waiting requests are in one list and notifications come from each. The phone connects to every computer directly, so the others work while one is asleep.
- `/clear` resets the context of any agent: it starts over in the same session, with the same folder, branch, model and mode. The conversation so far stays, one click away above the point of the reset, and a long session opens faster because only what follows is read.
- `/handoff`, also under the context ring of the input, has the agent write a note first. You can edit the note, and it goes to the agent with your next message after the reset.

### Changed

- Turning Remote on is all the setup a computer needs: Plyfold runs `tailscale serve` itself, again at every start, gets the certificate ready and shows the QR code with a pairing code. It leaves anything else you serve alone, and turning Remote off takes its own part back. Remote is marked as beta.
- The refresh button of the usage list shows a spinner while the limits are read.
- Settings are shorter to read: a description is there only where the name does not tell what a setting does or risks.
- A long conversation stays quick while an answer comes in: only the part that changed is worked out again, not every earlier turn.
- With several agents working, the view tabs, pane tabs, sidebar and status bar no longer do work for every piece of text that arrives.
- Images and audio in a tool's result, which the conversation does not show, are no longer sent to the window while an agent works. The session's log still keeps them.
- Opening a long session you have opened before reads its saved conversation in parts, and a save from an older version is skipped without reading it.
- Conversations of sessions you closed are released from memory even when their side panel had been open.

### Fixed

- A delegated or workflow session with full access can read files outside its worktree and the repository. Its commands always could, but the agent's read and search tools were declined. Editing outside the worktree is still declined.

### Security

- A repository's rule that allows edits no longer covers its `.git` folder, where hooks and settings can run programs: an edit there is always asked about. A delegated or workflow session with "Workspace write" cannot edit it.
- A permission request shows what goes with its command, such as the file it writes or the folder it runs in, and the full path of an edited file when the title does not.

## [0.30.3] - 2026-12-26

### Security

- What an agent may do without being asked is judged by where a path really leads: a link inside the workspace never makes a place outside it count as inside, also when the file or its folder does not exist yet.
- A delegated or workflow session with its own worktree edits files only there, as its access level says. The repository beside it can be read, not changed.
- What a session's agent uses to reach Plyfold's own tools (messages, delegating, workflows) no longer shows whole on a command line, which other users of the same computer can read.
- Git reads a session's worktree (before and after each turn, on a rewind, and for the file view's marks and changes) only while its `.git` is still the repository's. The check now also covers submodules: one whose own settings would run a program is refused.
- Plyfold Remote shows everything a permission request would do next to its command, such as the file it writes or the folder it runs in.
- An image or a file link in an answer never makes Windows look on another computer's share, unless the session works there itself.
- Without an editor installed, "Open file" shows a script or program as text or in its folder. It is never run.
- A plugin's approval also covers where the links in its folder lead: changing one asks again. A plugin with links inside its folder asks once more after this update.
- Attached images, the output of setup scripts and long prompts are kept in folders other users of the computer cannot look into (macOS, Linux).

## [0.30.2] - 2026-12-26

### Fixed

- Opening a very long session no longer uses up memory until the window goes black, which could happen at every launch while that session's tab was open. Its log is now read in parts, without the data of images the conversation does not show.

## [0.30.1] - 2026-12-25

### Changed

- A plugin's report also reads a check that starts by moving into a folder: `cd web && npm test` shows the same counts as `npm test`.
- Usage limits are read only when you open the usage list, press refresh or open a profile. Before, every profile with an open tab was read every five minutes in the background.
- Claude Code sessions use claude-agent-acp 0.119.2 (Claude Code 2.1.355), which has the latest fixes for being signed out unexpectedly. An agent whose launch you set yourself keeps it.

### Fixed

- Reading usage limits no longer stops the Claude Code or Codex CLI right after it answers, which could sign you out if it was renewing its sign-in, and never runs two of them at once.

### Fixed

- Plyfold Remote opened from an iPhone's Home Screen no longer has its bottom, such as the tabs, cut off.

## [0.30.0] - 2026-12-24

### Added

- Plyfold Remote: follow and operate your sessions from your phone, over your own Tailscale network. Plyfold serves the page from your computer, and no server run by Plyfold's makers is involved. It is off until you turn it on in Settings → Connections. See [docs/remote.md](docs/remote.md).
  - Phones pair with a one-time code and are approved on the computer. Each can view, or also operate if you allow it, and can be unpaired at any time.
  - Read conversations and changes, start sessions, send messages and photos, use `@` and slash commands, switch the mode, model and effort, and stop the agent.
  - Answer permissions and questions, and allow, answer or stop workflows. What is too long to show in full can only be allowed on the computer.
  - Encrypted notifications, sent straight from your computer to the phone's push service. None come while you are using the computer.
- ⌃⌘1 to ⌃⌘9 (Ctrl+Shift+1 to 9 on Windows and Linux) go to a view by its place in the title bar.
- Open a new, empty view with the + after the tabs in the title bar, ⌘⇧N (Ctrl+Shift+N), search (⌘K) or the menu of a view's tab.
- Drag a view's tab in the title bar to reorder the views.
- Settings → Repositories can be searched, lists the repositories used last first, and opens each on a page of its own. The settings button on a repository in the sidebar goes straight to it.

### Changed

- Settings is down to seven sections: General, Appearance, Sessions, Keyboard, Repositories, Connections (MCP servers and Plyfold Remote) and Info.
  - Notifications are two switches: when something needs you, and when work is done.
  - How many run at once is typed as a number, up to 99, and covers both queued tasks and the checks of comparisons.
  - The order of sessions and hiding suspended ones are in a menu at the top of the sidebar.
  - A Markdown file opens in the view used last.
- These are no longer choices: the status bar is always shown, the usage in it takes the room there is, the views open when you quit come back, and files, subagents, side chats and reviews open in the session's side panel.

## [0.29.1] - 2026-12-24

### Changed

- A pane with a single tab shows that tab again. Without it, the empty tab bar looked as if nothing was open.

### Fixed

- The app icon on Windows fills its space, so it is as large as other apps' icons in the taskbar. It kept the margin that macOS icons have.
- Updating on Windows no longer stops with "Error opening file for writing" on `artifact\node\win32-x64.exe`. The process behind artifact pages kept running after Plyfold quit and held the file; the installer now stops it first.
- A new side chat or fork no longer starts thinking by itself. When the original conversation had background work, Claude Code answered a notice about it in the copy, which used up usage and could hang.

## [0.29.0] - 2026-12-24

### Added

- Themes, under Settings → Appearance: Dark (as before), Black, Midnight, Espresso, Light and Paper, the more colorful Neon, Retro, Lagoon, Bubblegum and Citrus, or System, which follows the light or dark setting of your computer. The terminal, the window frame and artifact pages follow the theme.
- Plugins can add color themes (schema 7). A theme is a list of colors, five of them required, and one whose text would be hard to read is refused. See the [plugin guide](docs/plugin-guide.md).
- Tabs in the title bar, one per view. A view is a whole pane layout, so sessions placed side by side stay together, and opening one of them from the sidebar, a notification or the inbox goes to its view. Drop a session on a tab to move it into that view.
- "Open in new view" in the menu of a session, in the sidebar or on its tab, gives it a view of its own.
- ⌘⇧] and ⌘⇧[ (Ctrl+Shift) go to the next and previous view, and ⌘⇧W closes one. The keys can be changed in Settings.
- Double-click a view's tab to rename it. The menu at the end of the tabs lists every view.
- Usage lists every profile with its limits, how much of each is used and how long until it resets. Profiles without limits to show are listed below.
- Tabs can be split up, down, left or right from their menu, and a browser tab can be opened in your own browser from there.
- The Plugins screen shows the official plugins as cards, with a picture, version and description, and installs or updates one with a button. Installed plugins have a tab of their own, both can be searched, and Manual install takes a `.plyfold-plugin` file dropped or chosen. The list and the packages come from the plyfold-plugins repository, and a package is used only when it matches the SHA-256 in the list. Nothing is updated by itself.
- Your own plugins can be removed from the Plugins screen, with the keys saved for them.
- `@` also names profiles. The agent hands each one its part of the work, in a session of its own, and the answers come back to the session you asked in. For coding sessions, in the input and in a new session's first prompt. A named profile shows its agent's logo in place of the `@`.

### Changed

- Search, past comparisons, plugins, the trash, profiles and settings are icons in a strip at the left edge of the window. It stays when the sidebar is closed, and the sidebar keeps its space for sessions.
- Plugins have a screen of their own, opened from that strip or from search, instead of a section in Settings.
- Opening a session, or starting one with ⌘N, adds a tab to the active pane. It no longer swaps the panes for the layout the session was last seen in; one that is open in another view is shown there. Views, with their Git, diff and file tabs, come back after a restart.
- Artifacts and web pages share one Browser button. Its start page lists dev server addresses, session ports and your latest artifacts, and an artifact opens in the same tab under the same bar as a web page. Typing an artifact's address opens it there too.
- The mode, model, effort and context usage are inside the input's frame, in a row with the attach and send buttons, instead of a line above it. The text takes the whole width.
- Usage limits, the inbox and notifications moved from the title bar to a status bar along the bottom, which leaves the title bar to the view tabs. Settings can turn the bar off, which puts them back.
- The usage summary shows how much is used instead of how much remains, the same way as the list it opens.
- Tab menus start with the closing items, followed by renaming and splitting.
- A view with a single tab does not repeat its name under the title bar.
- The candidates of a comparison open together in the view they were started from, even when you move to another view meanwhile.

### Fixed

- `@` works while editing a queued message: files are attached, and sessions and profiles become who it goes to. A file whose `@` is deleted from the text is no longer sent.
- `@` works in text written without spaces, as Japanese and Chinese are: “@Codexに頼む” still goes to Codex, a file named that way stays attached, and typing `@` right after such text opens the list.
- Starting several sessions at once in one repository, as workflows do, could fail one of them with "failed to read .git/worktrees/…/commondir": git had met another worktree still being written. Plyfold now tries again.

## [0.28.1] - 2026-12-23

### Fixed

- The Files tab of a session's side panel was empty; it shows the file explorer again.
- Picking a content search hit in the Files panel opens the file at the matching line again, not at its top.

## [0.28.0] - 2026-12-23

### Added

- Ask a session's agent about lines of a file. In the Files panel, click a line number, drag over several or Shift-click to extend, then pick Explain, Review or Ask to fix to queue a request, or Quote in message to put the lines with their path into the session's message box without sending. Requests from several files collect at the bottom of the file view, each with an optional note, and Send sends them as one message, written the way diff comments are. Lines in a file's change can be picked the same way.
- Syntax highlighting in the file view and in code blocks in answers and Markdown files, in quiet colours that follow the theme. Grammars load only for the languages you open, and a long file is highlighted as you scroll.
- Find in the opened file with ⌘F (Ctrl+F): Enter and Shift+Enter step through the matches, which are marked in the text, with a count. It works in rendered Markdown too.
- Search file contents from the Files panel: type in its search box and switch from Name to Contents. Every file git does not ignore is searched, with Match case and Regular expression toggles; each hit shows its file, line number and line, and opens the file scrolled to that line. Up to 500 matches are shown, and the list says when there are more.
- Quick open with ⌘P (Ctrl+P): type part of a file name to find it in the focused session's working folder, then press Enter to open it in the session's Files view. The shortcut can be changed in Settings.
- More files open in the file view: PDF (fit to width, zoom, selectable text), SVG (drawn as an image, so its scripts never run), video and audio in the system player, and CSV and TSV as a table with a header row (the delimiter is detected, and the source is one click away). Office documents, archives and other binary files offer Open in default app instead of showing their bytes as text.
- Edit Markdown files in a session's file view. Preview, Edit and Source switch between the rendered file, a rich editor that looks like the preview (headings, lists, task lists, tables, code blocks, links, images, quotes) and the plain text with line numbers; Settings → Changes picks the one files open in, and files over 600 KB open in Source. YAML front matter is edited as text in a collapsible area above the document. Changes save a second after you stop typing and when you leave the editor, only inside the session's working folder, and only if the file on disk is still the one you opened. Blocks you did not edit (including ones you only moved or copied) are written back exactly as they were, line endings included, and a file you did not edit is never rewritten. While the agent's turn is working on the file, the editor is read-only and says so. When the agent changes the file, the view reloads it in place; with unsaved edits it merges both line by line, and if they overlap it offers Show diff, Use disk version and Overwrite with mine.
- Slash commands in the Markdown editor: type / at the start of a line (or after a space) for headings 1 to 3, bulleted, numbered and to-do lists, code, a table, a quote, a callout (written as a GitHub alert, `> [!NOTE]`, whose kind can be changed above it), a divider or an image from a path or URL. Typing filters the list, the arrow keys and Enter pick, Esc closes. It works with Japanese input: the full-width ／ opens it too, kana such as みだし find their items, and the Enter that confirms a conversion never picks.
- Move blocks in the Markdown editor: a handle appears to the left of the block under the pointer. Drag it to put the block elsewhere, or click it for Move up, Move down, Duplicate and Delete. ⌘⇧↑ and ⌘⇧↓ (Ctrl+Shift+↑/↓) move the block with the caret.
- ⌘⇧M (Ctrl+Shift+M) switches a Markdown file between Edit and Source. The shortcut can be changed in Settings.
- Needs you: an inbox in the title bar for everything waiting on you across sessions. Permission requests, agent questions, workflows waiting to be allowed, workflow questions, sessions that stopped with an error and comparison candidates whose checks failed are grouped by comparison or workflow, then by session, with when each arrived. Allow once, always allow or deny, pick the answer to a single-choice question, or allow or decline a workflow without leaving where you are; anything else opens the session at the request. Allow all answers a group's requests of one tool kind after a confirmation that lists them. ⌘⇧I opens it (change it in Settings → Keyboard), the arrow keys move and Enter opens. On macOS the Dock badge shows how many things wait on you.
- A workflow script is checked before you are asked to allow it. Plyfold compiles it and runs it once against stand-ins that start no session, run no command and spend no tokens; a syntax error, a misspelt `plyfold` function, a command it did not declare, an unknown profile or an error it throws goes back to the agent with the line when known, to fix and send again. You only see scripts that passed.
- Typed workflow results: `plyfold.agent({ ..., schema })` and `plyfold.reply(session, prompt, { schema })` take a small JSON Schema (`type`, `properties`, `required`, `items`, `enum`, `additionalProperties: false`, `description`). The session is asked to end its answer with a `json` block matching it; Plyfold reads the last one and resolves with `data`. An answer without one, or one that does not match, gets a follow-up in the same session listing what is wrong, at most twice; after that the call resolves as failed with the mismatch as its error. The check before you are asked refuses a schema that uses anything else.
- `plyfold.agent({ ..., retries })` (0 to 3) continues a session whose turn failed (an agent error, a crash, a usage limit) with a short prompt in the same session and worktree, and `timeout_minutes` stops its turns after that long, resolving as stopped. The workflow side panel shows on each session's row how many re-asks and retries it took, and the record notes each one.
- Ultra Workflow: a workflow whose coordinator is an agent session instead of a script. An agent calls `run_ultra_workflow` with a goal and the limits (access, allowed profiles, commands, budget, sessions, concurrency); you allow it on the same card as a workflow, which shows the goal, the orchestrator's profile and the limits. Plyfold then starts one orchestrator session in its own worktree that plans the work (`plan_set`), starts a session per task (`task_start`), waits for them (`task_wait`), checks them with the declared commands (`run_check`), judges them (`task_done`) and ends with `finish`, whose summary comes back to the session that started it. Plyfold enforces dependencies, the access ceiling, the allowed profiles, the declared commands, the budget, the session limit, the concurrency and a 4-hour limit, and notes every tool call in the workflow's record. It restarts an orchestrator whose turn failed once, wakes it when a task ends while it is idle, and asks it once to continue or finish before failing the workflow. The side panel shows the goal and the plan with each task's state.
- Start an Ultra Workflow from the window: the start mode Ultra Workflow in a new session's draft (the chosen profile runs the orchestrator, the text is the goal), or `/ultra-workflow` in a coding session's "/" menu, which opens a form above the composer. The allowed profiles, the access ceiling, the commands and the limits are one click away with the engine's defaults, and the form checks them before sending. It then waits on the same approval card as a request from an agent.
- The workflow side panel shows an Ultra Workflow's orchestrator pinned on top with its state, and its plan as a task list in dependency order: each task's state (waiting on dependencies, ready, queued, working, waiting for review, failed, stopped, done, skipped), profile and session, with its detail, dependencies and the orchestrator's note on hover or when opened. Done and skipped tasks fold away; the sessions, goal, shared state and record stay one click away.
- Needs you lists an Ultra Workflow task whose run failed until the orchestrator judges or restarts it, and any workflow that failed while Plyfold was open, under its workflow.
- Suspend and Resume in a session's right-click menu in the sidebar. Suspend stops the agent now, as the idle timer would; it is refused, saying why, while a turn runs, a permission request or question waits, or subagents and background work are still going. Resume reconnects the agent, as the next prompt does. The filter button beside Comparison history hides suspended sessions (pinned ones and those open in a pane stay).
- Each session keeps its own working view. Opening a session from the sidebar or ⌘K saves the panes around the one you leave (its Git, Files and diff panes, previews, file viewers and terminal tabs, and its side panel) and brings back the ones you had around the session you open. Terminals of a view you leave keep running out of sight until you come back or quit Plyfold; after a restart the view comes back without them. A session without a saved view opens in the current layout, without the panes of the session you left.
- Manage agents from Profiles: an agent's default profile shows how it starts (command, arguments, environment variables) and its version. Built-in agents (Claude Code, Codex, OpenCode, Antigravity) can move to the ACP Registry's newer version, be started another way, and be reset to Plyfold's own launch. The registry is read when the screen opens; nothing updates on its own.
- Add an ACP agent that is not in the ACP Registry by its command (Profiles → Add agents → Custom), and remove agents added by hand.
- Diff comments work for every session, not only the runs of a comparison: open Diff comments in a session's diff, pick lines, write what to fix, and send them to that session. A comment is sent only while the diff it was written on is still the one shown. In a comparison they work as before.
- Sync in the Git pane, for a branch that both you and the remote moved on: it replays this branch's commits on top of the remote's (pull with rebase) and pushes. It is refused while there are uncommitted changes.
- Generate next to the commit message: the session's agent writes a message for the uncommitted diff, following the style of the latest commits. It runs in a turn kept out of the transcript.
- "Have the agent fix failing checks" when an open PR's checks fail: the session gets the failing checks by name, with their links, and is asked to fix and commit.
- Start branch for a new session's worktree. The workspace popover lists the local and remote branches, with the remote's default branch (origin/HEAD, for example origin/main) picked; the draft shows the branch it will start from. Before the worktree is made, Plyfold fetches the remote briefly; offline, or without a remote, the session starts from what is known locally (the branch checked out in the folder when there is no remote). Sessions started together for a comparison share one fetch, so they start from the same commit.
- Rename branch in the Git pane's ⋯ menu, while the branch has not been pushed (and so has no PR).
- Git state in the sidebar. A session row with a worktree shows one icon when its branch needs a look: a conflict, a merged PR, an open PR (red when its checks fail), uncommitted changes or commits to push. The tooltip lists each of them. It reuses what the Git pane reads and reads on its own only on focus or after a change, never on a timer and not during a turn.
- Settings → Worktrees, also under "Clean up worktrees" in a session's right-click menu: every session worktree with its branch, last activity, size (when it is cheap to count), and whether its commits are merged or how many are not. Select several, or all merged ones, and delete them with their sessions. As when deleting one session, a branch with unmerged commits is kept and reported.
- When a session's PR is merged, the Git pane asks once: "Merged. Remove the worktree?" Not now hides the question for that session, and Clean up stays in the ⋯ menu.
- Create PR straight from a comparison. Once you pick a candidate (the merge step is open), or right after combining candidates, Create PR sits next to the merge: it checks that gh is installed and signed in, then offers a title and description drafted from the comparison (the prompt, which candidate was picked out of how many, whether the verdict agreed, your reason, the checks it passed and its diff size) to edit. It commits any uncommitted changes, pushes the branch and opens the PR into the candidate's start branch, the same way the Git pane does. The row then shows the PR and its state as the Git pane does.
- Per-repository setup kept in the repository. An optional `.plyfold.yaml` at the root declares setup commands for each new worktree, the default start branch, and the default checks for comparisons; an optional `.worktreeinclude` (gitignore syntax) lists untracked files, such as `.env.local`, to copy into each new worktree. The setup commands never run silently: the session shows them the first time and waits for "Run and remember" or "Skip", and an allowed list runs without asking until it changes. A bar above the message box shows the command running, or the one that failed with its output and a Rerun button; a failed setup does not stop the session, and "Rerun setup" is in the session's right-click menu. See [docs/repository-setup.md](docs/repository-setup.md).
- Rewind to a message: Rewind to here, in a message's actions, starts a new session that continues from just before that message. Its first prompt carries a summary of the conversation up to there, and the message waits in its input to be edited and sent. Conversation and files also resets the new session's worktree to how the folder was before that turn (worktree sessions only). The original session stays as it is, and the new one links back to it with Rewound from.
- Fork from here, in an agent reply's actions, starts a new session that continues after that reply. Its first prompt carries a summary of the conversation up to and including the reply, and it gets a worktree holding the files as they were when that reply's turn ended (also when the original session works in its folder directly). It runs on the session's own profile by default; any other can be picked, along with a message to send it first. Picking several profiles starts them side by side from that same point as a comparison, each sent the same message, to judge and combine as usual. The new sessions link back with Forked from.
- Restart agent in a session's right-click menu: the agent starts again on the same conversation (session/load), so it loads MCP servers and settings added since it started. It is refused, saying why, in the cases where suspending is (a turn running, a request waiting, background work, an agent that cannot reopen a conversation).

### Changed

- Sessions a workflow starts can use their workflow tools (the shared state, and an orchestrator's tools) at every access level; Plyfold checks those calls itself.
- ⌘K finds sessions by repository and branch as well as by title, comparisons, and files opened lately, besides messages and commands. Enter jumps there.
- The Files panel is now a file explorer of the session's working folder instead of the list of files the agent touched. It shows the whole tree a folder at a time, marks each file git sees as changed (M), added (A), untracked (U), deleted (D), renamed (R) or in conflict (C), and dots the folders that hold changes; ignored folders are dimmed. Changes only narrows the tree to changed files, and search finds a file by name. A changed file opens on its change against the last commit, with its contents one click away. Drag a file onto an input to attach it; right-click to open it in the editor, show it in Finder or copy its path.
- Claude Code sessions run their subagents as Plyfold sessions: the Agent and Task tools are taken away and the agent hands work to `delegate` with its own profile. A foreground subagent used to hold the turn, so messages sent meanwhile waited in the queue until it ended; now the turn stays free and they arrive right away. Children start from the latest commit in their own worktree. Settings → Sessions turns it off.
- Finished subagents, delegated sessions, workflows and background tasks start folded in the side panel, below what is still running; open the 「終了」 row to see them. The workflow list now splits running and finished ones the same way, and a subagent's finished handback card in the transcript starts folded.
- A turn that finishes well posts its notification without a sound and never counts toward the Dock badge; it only marks the session unread. Permission requests, questions and errors still play one.
- Long prompts are delivered as a file instead of refused. A `delegate`, `plyfold.agent` or `plyfold.reply` prompt over 60,000 bytes (about 20,000 Japanese characters), as surveys build from earlier answers, is written whole to a Markdown file the session reads, and the agent gets a short prompt that points to it and shows its first 2,000 characters. In a session's own worktree or empty folder the file is `.plyfold/prompts/<n>.md`, kept out of git through `.git/info/exclude` so it never shows in diffs, combines or commits; for a shared, read-only folder it goes under Plyfold's state directory, which the session may read at every access level, and is removed when the session is deleted. A prompt over 4 MiB is still refused, with its size and what to do instead. The workflow check before you are asked accepts long prompts the same way and writes nothing.
- Superweave is now called a workflow everywhere you and the agent read it: the approval card, the side panel tab, notifications, settings, the `run_workflow` tool description and its messages, in every language. Nothing else changes: settings, stored workflows and the tool's name stay as they were.
- Conflicts are no longer undone behind your back. When a sync stops on conflicts in a session's worktree, the Git pane says "In conflict (N files)", lists them, and offers "Have the agent resolve" (the session gets the files and git's output, and is asked to resolve, stage and finish) or "Abort and restore". In the original folder (a session working without a worktree) a conflicting sync is aborted as before, and the message names the files. Merging into the original folder still aborts on a conflict.
- Plainer words in the Git pane and the diffs. Fetch is now "Fetch from remote", and Fetch, Push and Pull say what they do on hover. "Upstream" is "Remote". The checkout switch reads "This session" and "Original folder (read-only)", with a line on why the original folder is only shown. The diff tabs are "Uncommitted" and "All changes on this branch (from main)" in every pane, described in plain words instead of git terms. Discard and merge use the same words everywhere ("Discard changes", "Merge into main"). A new session's workspace choice reads "Work in a worktree" or "Work in the original folder".
- Creating a PR checks that gh is signed in to the repository's host before pushing, and says which `gh auth login` command to run when it is not, instead of pushing and then failing.
- The Git pane puts one next step forward and never leaves you without one: resolve a conflict, commit, "Push and create PR" (one step instead of push, then PR), Sync, Pull, Push, fix failing checks, and Clean up once merged (it deletes the session with its worktree and branch, keeping a branch that still has unmerged commits). When nothing applies, one line says why (a turn is running, no remote, a detached HEAD, waiting for checks or a review). Fetch, Push, Pull, Sync and the rest stay in the ⋯ menu.
- The commit box is always there at the top of the Git pane instead of behind "Commit…": the message (the session title to start), the changed files with their added and removed lines (click one to open its diff, untick it to leave it out), and Commit. Cmd+Enter (Ctrl+Enter on Windows) commits.
- A new session no longer starts from whatever the original folder has checked out: it starts from its start branch (see Added), and "Merge into main" merges into that branch. When the original folder has another branch checked out, the merge is refused with a message naming both branches, instead of merging somewhere unexpected. The top of the Git pane shows the branch, the branch it merges into, and how many commits each has that the other lacks. Sessions from before keep their branch and keep merging into the branch checked out in the original folder.
- New branches are named after the session: `plyfold/<words from the first prompt>-<short id>` (ASCII, lowercase, about 30 characters), or `plyfold/<id>` when the prompt has no usable words (a Japanese-only prompt, for example). Existing branches keep their names.
- Deleting a session with "Delete worktree and branch" no longer loses unmerged work: the worktree goes, but a branch with commits that the original checkout's branch (or the branch's upstream) does not have is kept, and the sidebar says which branch, how many commits, and how to delete it by hand. The confirmation shows the count before you delete. Cleaning up after a merge works the same way.

### Fixed

- Messages between sessions arrive in the order they were sent. When the recipient was busy, each message waited on its own and the first to notice the turn end went in first, so a later reply could arrive before an earlier one.
- The workflow tab in the side panel keeps its own icon while a workflow runs (colored, like the subagent tab) instead of turning into a spinner.
- Opening a subagent from its card shows it in the side panel even after it was popped out once; the popped-out tab no longer stays in the tab bar.
- The @ file list no longer comes back for a mention that is already finished: a quoted path with its closing quote typed, or a picked path with text typed straight after it (as Japanese often goes on without a space).
- The Git pane tells "No PR yet" apart from "Could not look up the PR"; a failed lookup used to stay on "Loading".
- The queued prompts and waiting messages above the composer no longer let the transcript show through.

## [0.27.1] - 2026-12-22

### Added

- The model menu takes a model id the agent does not list yet: type it in the search line (for example `claude-opus-5-6` before Claude Code lists Opus 5.6) and pick Use. The agent decides whether it runs it; if not, the transcript says why. A model picked this way is kept when the session reopens.

## [0.27.0] - 2026-12-21

### Added

- What fills a session's context window: Show breakdown under the context meter lists the system prompt, tools, MCP, skills, the conversation, free space and the compaction reserve, with their tokens. A plugin reads it (schema 6, a context reader): Plyfold sends the plugin's command to the agent in a turn kept out of the transcript and the usage numbers. The `claude-context` example reads Claude Code's `/context`; see the plugin guide.

### Changed

- Superweave and delegated sessions work on their own by default, in a sandbox: Read-only, Workspace write or Full access (the old Read only, Edit and Commands). It starts at Full access, still only inside their worktree; you can lower it when allowing a Superweave, where a table shows what each level allows, and `delegate` takes an `access` too. Plyfold answers their requests by that access instead of asking you, and keeps their mode on one that asks Plyfold first, so switching them to a mode such as Antigravity's YOLO can no longer bypass it.
- Antigravity's own skill file (`skills/system/run-workflow/`), which it writes into the working folder when it starts, no longer shows in the diff: Plyfold adds it to the repository's `.git/info/exclude`.
- A message from another session joins the recipient's running turn at its next break, as your own follow-up does, when the agent takes input during a turn (Claude Code). Other agents still get it when the turn ends.

## [0.26.1] - 2026-12-21

### Changed

- A notice that a session stopped with an error, stalled or waits for you leaves the notification list once you mark it read, and stays read after a restart or a rename. It comes back only if the session leaves that state and returns to it.
- What you type in a session's input or a new session's draft, with its recipients and attachments, is kept when you switch tabs, close the pane or restart Plyfold. A new session's draft is kept until you start it or close its tab, but not across a restart.
- A turn's changed-files button shows on hover, like the copy and other buttons beside it. The time and the numbers stay in view.
- A queued prompt takes one line too: the start of its text and any attachments, with send-now, edit and remove as icon buttons. Open the line to read the whole prompt; double-click it, or press edit, to change it.
- A message waiting for this session to finish takes one line: its sender and the start of the text, with send-now and drop as icon buttons. Open the line to read the whole message.

### Fixed

- A message from another session failed with "in the middle of a turn" when the recipient's turn ran longer than five minutes. It now waits until that turn ends, shown in the recipient's pane, where you can send it now or drop it.
- A session could refuse every prompt as "in the middle of a turn" for hours. On reopening a session, Claude Code can start a turn of its own (to deliver an old background-task notice) and never end it, and Plyfold waited for that turn. A prompt from you now goes in anyway: the hanging turn is ended as stopped, and Claude Code queues the prompt if it is still working.
- Windows is no longer a preview: the Windows build is supported like the macOS one. Linux stays in preview.

### Fixed

- A session could refuse every prompt as "in the middle of a turn" for hours. On reopening a session, Claude Code can start a turn of its own (to deliver an old background-task notice) and never end it, and Plyfold waited for that turn. A prompt from you now goes in anyway: the hanging turn is ended as stopped, and Claude Code queues the prompt if it is still working.
- Deleting a session on Windows could fail with "is not a working tree" when an earlier try had removed the worktree's `.git` but not the rest of its folder. Plyfold now finishes removing such a folder itself, only ever under its own worktree folder.

## [0.26.0] - 2026-12-20

### Added

- Combine changes (Compare) now works hunk by hunk. Loading a source candidate's changes shows, for each file, whether the base candidate has the same change, left the file untouched, or changed it too, with counts of each. A file with several hunks opens to show them, and each hunk can be picked on its own. While picking, Plyfold tries the picked changes on a throwaway copy of the base candidate and marks each file as applying, conflicting or not applying; the combined candidate can be created once nothing conflicts. Both candidates stay as they were.

### Changed

- Sessions message each other without conditions. An agent can find any open session with list_sessions and send to it at once; there is no confirmation card and no setting for it any more, and no one-message grant that runs out. Plyfold still marks the answer to a request as a reply, so two agents do not keep answering each other.
- The window no longer freezes while the session list, Superweave runs or the comparison history load from the database, or while sessions are pinned, restored or have their checks and comparison records saved. Deleting a session or emptying the trash removes worktrees and folders without holding up other work, and reading a key from the keychain no longer blocks profile settings.
- The Git pane reads a session's branch and remote state with fewer git processes: finding the merge target no longer runs a full status, fetch, push, pull and the pull request lookup skip it, and the pane and header share one read when they ask at once.
- An untracked file larger than 16 MB is shown as binary in a diff, as git does for large files, instead of being read whole into the patch. Diff counts no longer build the patches of untracked files at all.
- The terminal sends a burst of output to the window in messages of up to 64 KB at most every 16 ms, instead of one message per read, so a long build log no longer floods the window. Output after a pause, such as a typed key's echo, still shows at once.
- Starting Plyfold marks the previous run's sessions closed in one database transaction, and a suspended session no longer gets a new log entry for it, so its saved transcript is reused when it is opened.
- File search for @-mentions reads at most 200,000 paths from git, and searches typed while the list is being read wait for that read instead of each running git.
- Typing in a session's composer stays responsive while the agent streams: the composer, its pickers and the slash and mention menus no longer redraw on every streamed chunk.
- A comparison in a hidden tab no longer redraws while its candidates stream, and subagent cards, tabs and the side panel's subagent header no longer redraw for each line their subagent writes.
- An expanded thought parses only its newest paragraph as it streams instead of the whole thought on every update.
- Following the end of a streaming conversation measures the view once per frame instead of on every line that changes height.
- The browser button and tool group summaries no longer rescan every tool output and diff on each tool update; each is read once.
- Opening a session reads its conversation, the agent's details and its approval mode at the same time instead of one after another.
- Each message's time and each turn's numbers (end time, tok/s, tokens, cost, time taken, changed files) are always shown, instead of on hover. The setting that chose between the two is gone.
- Several pasted images with the same name in one message, sent to an agent that takes images only as files, no longer overwrite each other: each is saved under a name of its own, and a saved image is never written over an existing file or through a link.
- A plugin request that reads back two secrets, one containing the other, no longer shows part of the longer one: the longer secret is masked first.
- A plugin request that fails in curl no longer returns secrets quoted in curl's error message; they are masked as in a response.
- The Files panel's tree asked git again for every opened folder still loading each time one answered, so opening many folders made a burst of git calls. Each folder is now asked for once.
- A Superweave workflow in the side panel scrolls again when its records, log or result are longer than the panel. The card used to shrink to the panel's height and cut them off.

## [0.25.1] - 2026-12-20

### Fixed

- A Superweave session allowed to edit files could have its edits declined as "beyond its access". Claude Code names the file of an edit only in the tool's input at times, and Plyfold read only the separate location list, so an edit inside the worktree looked like one outside it. Edits are now judged by the file they name either way, in Superweave, conversations and side chats.

## [0.25.0] - 2026-12-20

### Added

- Plugin hooks (schema 5) for three more moments: `permission_request` runs when an agent asks to use a tool, so a plugin can post the wait to a chat; `pr_create` can set the title and body of a pull request Plyfold opens; `branch_status` adds a row per plugin to the Git pane with a state, a label and a link, for example the branch's CI. See `docs/plugins.md`.
- Plugin sources (schema 5): a plugin can list items from a service, such as a tracker's open issues. The new session draft shows From an issue, and picking one fills the prompt with its title, text and link, to start a session or a comparison from it. An example lists a GitHub repository's open issues.
- Agents can message other sessions on their own: `list_sessions` lists the open sessions, and `send_message` takes a session id when there is no grant, so a conversation between sessions can go on past one reply. By default each such message waits for the person, like a tool permission: a card above the sender's composer, the tab and sidebar showing a permission wait, and a notification. Settings → Sessions can let them go without asking. Messages to a session named with @, and replies, never ask. In the sender's conversation each message is a card of its own: to whom, the text, and whether it was sent, is waiting for you or was not sent.

### Fixed

- An agent's message to another session no longer asks twice: Plyfold answers the agent's own permission prompt for `send_message` and `list_sessions`, since it confirms the message itself.
- A command or search whose text mentions a Plyfold tool, such as `grep run_workflow`, is no longer shown as a Superweave, delegate or message card.
- Settings → Plugins and the install dialog now list the schema 5 hook events, so a plugin that only uses them still shows what it can do.

## [0.24.0] - 2026-12-19

### Added

- The usage limit bars mark how much of each window's time has passed with a white line: usage left of the line is ahead of an even pace.

### Changed

- "Remaining limit" is now "Usage", and it shows when the limits were last read (24-hour time) next to the refresh button.
- The side chat takes no attachments: no attach menu, no dropped files or pasted images, and no @ files.
- A streaming answer fades in: new text comes up from transparent over 0.4 s instead of appearing word by word, and a new line (a paragraph, a list item, a heading) also rises a few pixels into place. The block cursor at the end is gone. Reduce motion turns the fade off.
- While an answer streams, the view glides to each new line at the same pace on any display, instead of jumping by a line.

### Fixed

- Scrolling up while an answer streams is no longer pulled back to the end: any move up by the reader stops following at once, and reaching the end again starts it. Content above changing height no longer stops following by itself.
- Scrolling up through a long conversation while it streams no longer jumps far back; the turn at the top of the view is found even when the view starts between two turns.
- What a turn changed (files, lines added and removed) waits for the pointer on the answer like the time and the numbers, instead of always showing.
- Opening the files one turn changed no longer shows "The session doesn't exist".
- A finished Superweave workflow no longer lists sessions that were still waiting for a place when it ended.
- Deleting a session on Windows no longer fails with "Permission denied" while its agent's processes are still exiting; removing the worktree is retried for a few seconds.

## [0.23.0] - 2026-12-18

### Added

- Each turn notes the files it changed. Before and after a turn, Plyfold reads the session's folder as a git tree (untracked files included, ignored files left out, the real index untouched) and, when they differ, shows the count of files and added and removed lines on the turn's stats row. Clicking it opens that turn's diff, commits made during the turn included. The trees are kept under `refs/plyfold/turns/<session>` until the session is deleted. (#107)
- Plugin integrations (schema 4): a plugin can declare `network:<host>` permissions and `secrets`. Its hooks call `plyfold.fetch(url, { method, headers, body })`, which reaches only the declared hosts over HTTPS, with no redirects and with size, time and count limits. Secrets are entered in Settings → Plugins, kept in the keychain under the plugin's folder, and written as `{{secret:name}}` in a request, so a hook never reads them. The install dialog and Settings list each host as "Connect to <host>". examples/plugins/slack-on-turn-end posts to Slack when a turn ends. See docs/plugins.md.
- Settings → Conversation → Always show turn stats keeps each turn's time and numbers in view.

### Changed

- The side panel's subagent list puts the children still working on top and folds the finished ones below, like the background shells.
- The side panel's touched files are a folder tree, like Finder: the folders git tracks are listed even when nothing in them was touched (they open empty), folders with touched files open by themselves and show how many, and a search box narrows the tree to matching files.
- Clearing a side chat asks in a small card that says what happens, with Cancel focused.
- The header's buttons name themselves on hover, with their shortcut (⌘⇧D for the diff, ⌘J for a side chat). The Git button moved into the ⋯ menu, labelled with its branch and the number of commits not pushed yet.
- The model chip keeps the model's name when the composer is narrow; the effort gives way first.
- A calmer UI. The sidebar shows a session's state as an icon on the title line and the state's name on the line below, so titles are no longer cut short. The diff and compare buttons name what they count. Tool summaries read as counts ("Ran 3 commands", "1 file") with correct singular and plural forms, and the running, pending and failed counts stay at the end of the same line. The mode chip no longer carries the ⇧⇥ hint (it is in its tooltip), and the context gauge is labelled. The permission card has two buttons, Allow and Deny, with "Always allow this" as a checkbox; stopping the turn is left to the composer, except in a subagent's pane. The Superweave card in the conversation shows a progress bar, the current phase and how many sessions are done, and its Stop button moved to the side panel. A turn's time and numbers, and a message's time, appear when you point at it, while what the turn changed stays in view. The date divider writes "Today" and "Yesterday" with a capital where the language has one.
- Settings → Plugins folds each plugin into one row; its commands, providers, hooks, permissions and keys open on demand, and keys are set and replaced in place.

### Fixed

- The quote waiting above a side chat's composer can be removed again: the transcript no longer reaches under it and takes the remove button's clicks. Its colored left edge is gone.
- The shimmer on a running tool summary or the working label no longer sweeps only part of the text, over and over, after the text grows.

## [0.22.0] - 2026-12-18

### Added

- Superweave can ask the person: `plyfold.ask(question)` shows a question above the composer, with choices (one or several) and, if the script allows, a written answer, and the program waits for the answer. The session shows as waiting for you, a notification is posted, and the question and answer go into the workflow's record.
- Superweave sessions can work somewhere other than a fresh worktree: `workspace: "shared"` reads the asking session's folder, `workspace: "none"` gets an empty folder (both read only), and `from: session` starts a worktree from another session's work, uncommitted changes included.
- Superweave shared state: `plyfold.state.get(key)` and `plyfold.state.set(key, value)` keep values the script and its sessions share. Sessions a workflow started get `workflow_state_get` and `workflow_state_set` tools for the same values, for example to claim files or hand a finding to others. Changes are saved with the workflow, noted in its record, and listed in the side panel.
- Superweave can run commands it declared: `run_workflow` takes `commands` (for example `npm test`), which the approval card lists, and `plyfold.run(command, { session })` runs one of them in the worktree of a session the workflow started and returns its status and output, so the script can judge tests and builds itself. Each run is noted in the record.
- Plugin hooks (schema 3): a plugin can run a handler when a turn ends, before a merge, when a session is created and when a comparison ends. It runs in the same sandbox as transforms and reaches Plyfold only through the permissions it declares: `git:read` (the session's changed files), `checks:run` (one of the repository's checks), `session:prompt` (send the session a message) and `notify`. A `before_merge` hook can stop a merge with a reason. Settings → Plugins and the install dialog list each plugin's hooks and permissions in plain words, and its hooks can be turned off. examples/plugins/lint-after-turn sends lint problems to the agent after a turn. See docs/plugins.md.

- A folder that is not a git repository can be made one from the new session screen or the Git view: Enable git runs `git init` with an empty first commit, leaving the folder's files uncommitted, so worktrees, review and comparison become available.
- `/cd folder` moves a session that works in a folder directly (no worktree) to another folder. The agent is reopened there with session/load, so the conversation carries on, and the composer completes folder names. Agents that cannot reopen a conversation, sessions in a worktree, conversations and side chats keep their folder.

### Changed

- Lighter turn ends and Superweave runs: plugins are found once and reused for a few seconds (or until one is installed, approved or has its hooks turned off) instead of being read and hashed again at every turn end, and hooks are looked up off the async workers. A Superweave's record is shared with every listener instead of copied for each, declined tool requests are saved with its progress, and a shared value is checked without writing out the whole state. Worktree creation, snapshots, the merge target and a Superweave's token count (now read for its own sessions only) run off the async workers, and answering a Superweave's question no longer writes on the main thread. The Superweave card builds its log, result and record only when opened and redraws a session's row only when it changed, finished Superweave records of sessions no longer shown are let go, and a hook that times out stops the check it started.

### Fixed

- Downloading an update looks at the release feed again first, so it gets the newest version even when the offer was found hours earlier, and drops the offer if nothing newer is left. Settings → Info can check again while an update is offered.
- The folder button on the new session screen is the same size as the pickers beside it, and choosing between a worktree and the folder itself shows two options that say what each does.

## [0.21.1] - 2026-12-17

### Added

- Plugin transforms (schema 2): a provider's `models` or `usage` can name a `.js` file whose `transform(response)` returns the models or the usage windows, for responses that need more than JSON Pointers. It runs in its own QuickJS runtime with no network, files, timers or keys, for at most 2 seconds and 32 MB. See docs/plugins.md.
- Plugin reports (schema 2): a plugin can read a verification command's outcome (for example `cargo test`) into passed, failed and skipped counts and the failing tests, shown beside the command in Compare and kept with the evidence. examples/plugins/cargo-test-report reads `cargo test`.
- Superweave governance: a workflow runs at an access level (read, edit or commands) the person picks when allowing it, and its sessions never ask: Plyfold allows what the level covers inside their worktree and declines the rest. `run_workflow` can also limit the profiles it may use, the sessions it may start and the tokens its sessions may use in all, past which it stops. Each workflow keeps a record of what was allowed, started, ended and declined, shown in the side panel.
- Quitting while sessions are working asks first and lists them; with none working, Plyfold quits as before. On macOS this covers Cmd+Q, the Dock and other apps asking it to quit.

### Fixed

- On macOS, notifications go through the current UserNotifications API instead of the deprecated NSUserNotificationCenter, and Notification Center groups each session's notifications.
- A question card with many fields scrolls inside its frame, so its rounded border and its buttons stay in place.
- An answered question in the transcript shows only the answers: the heading is no longer repeated, empty optional fields (such as an unused "Other" note) are hidden, and the agent's echo of the questions is left out.
- A session whose Superweave waits to be allowed shows as waiting for permission in the sidebar and its tab, and a macOS notification is posted for it like a permission request.
- Superweave shows whether it is working: the side panel's tab shows a spinner while a workflow runs (a shield while one waits to be allowed), and each workflow in its list shows its state.
- A Superweave script that never calls `plyfold.agent` (one that only inspects the API) is refused before it reaches the approval card, with the API in the error, and the tool's description says it is the whole API.
- The command and config directory fields in Profiles show an example for the profile's agent, instead of a Gemini command and a Codex folder for every agent.
- In a narrow side panel, a Superweave agent row keeps room for its title: the model and effort, then the profile name, move to the tooltip.
- A message to another session that mentions it in the middle no longer shows a second mention at the start; the mention in the text is shown as the session.

## [0.21.0] - 2026-12-16

### Added

- Notifications: clicking one opens the session it is about (macOS). New kinds, each with its own switch in Settings → Notifications: a Superweave finishing or failing, a delegated session finishing its turn, a session stopping at a usage limit, and a session stalling. Notifications that come within a moment of each other go out as one, listing the first few. A Superweave's own sessions no longer post a notification each.
- Plugins: a folder with a `plugin.json` that adds slash commands to the composer. A command is a prompt template (`{{args}}`, `{{cwd}}`, `{{branch}}`, `{{profile}}`), sent as an ordinary message; nothing in a plugin runs. Plugins live in Plyfold's plugin folder or in a repository's `.plyfold/plugins`, and a repository's plugin is used only after you approve its exact content in Settings → Plugins. See docs/plugins.md and examples/plugins.
- Plugin providers: a plugin in Plyfold's plugin folder can declare an API provider (base URLs per API family, key prefix, and optionally a models list and usage windows read by JSON Pointer). A custom-provider profile can pick it, which fills and locks the base URL, suggests the provider's models, and shows its usage in the header and Profiles. The OpenKodo provider is released from github.com/Tettu0530/plyfold-plugins.
- Plugin packages: a `.plyfold-plugin` file (a zip of a plugin folder) installs from Settings → Plugins → Install from file, by dropping it on the window or by opening it from Finder or Explorer. Plyfold shows its commands and, for a provider, the hosts it sends requests to, and installs it only after you confirm. A package with the same id replaces the installed one.

## [0.20.1] - 2026-12-16

### Added

- Suspend idle sessions to free memory (Settings → Sessions, 15 minutes by default; off, 5, 15, 30 or 60). A session that has done nothing for that long has its agent stopped and looks idle as before; the next message reopens it with its conversation (session/load). Sessions in a turn, waiting on a question, running background tasks or subagents, with delegated sessions or a Superweave still working, and agents that cannot reload a conversation are left alone.

### Changed

- An agent that npx has already installed (an exact `npx -y package@version`) starts directly with node, so npx no longer stays alive beside every session (about 10 MB each). A version npx has not fetched yet still goes through npx.
- Less work on each streaming update: the turn clock lives apart from the session info, so only the small parts that show it re-render; sidebar rows, comparison and recipient lists read only what they show; and the closed side panel does no work.
- Tabs behind the selected one rest: a hidden session's transcript no longer re-renders while it streams and catches up when shown, Git, file and comparison views read and refresh only while visible (returning to the window no longer starts a git call per hidden tab), and at startup only the selected tab of each pane loads its history.
- Long runs keep less in memory: deleting a session or emptying the trash clears everything kept for it (side chats, workflows, mail, subagents and more) in the window and in the engine, transcripts nobody is looking at are let go of after a turn ends (not while a background task still runs), and a cached file list is released once it expires.
- Idle sessions no longer wake every second: the stall watchdog sleeps until a turn starts or its deadline comes. Session updates are parsed once instead of twice, and logging no longer takes a lock shared by all sessions.
- Lighter SQLite work: prompt lookups use the usage index instead of scanning every frame, the daily usage check no longer reads prompt contents (which can hold megabytes of images) and runs off the async workers, and reopening a session flushes queued events once instead of once per page.
- The shimmer on running tools and other pseudo-element animations stop in hidden tabs, the closed sidebar and a hidden window, and the remaining spinners use the shared one.

### Fixed

- Closing a session on macOS and Linux now ends everything its agent started. Only the first process (often `npx`) was ended, so the agent's own server and MCP servers kept running, using memory and holding the session's lock; Codex then refused to reopen it ("in use by another Codex client"). In Superweave, a session that cannot be reopened now makes `plyfold.reply` resolve as failed instead of stopping the whole workflow.
- While subagents work and the main agent has gone quiet after writing, the session shows "Waiting for subagents" again, without the speed and time that only described the subagents.
- Long answers are no longer lost. A Superweave script gets each session's whole answer (it was cut at 12 KB), and a workflow result or delegated answer too long for the asking agent arrives with a note; the new `read_result` tool reads the rest in pages. Workflow results are kept up to 1 MB.

## [0.20.0] - 2026-12-15

### Added
- Superweave: an agent can hand Plyfold a JavaScript program (the `run_workflow` tool) that starts many sessions in parallel, with any profile, and combines their answers. The program runs in an isolated QuickJS runtime with no file or network access. It runs only after you allow it on its card in the transcript, which then shows its progress, the sessions it started, its log and its result, and can stop it. The result comes back to the asking session as a message.
- Cap how many verification commands run at once across all comparisons (Settings → "Simultaneous checks", 2 by default). Commands wait for a free slot and show as queued meanwhile; stopping a run marks the commands that never started as canceled, apart from the one interrupted. A new "Run one at a time" option runs each command alone, with no other checks beside it, so durations can be compared. (#115)
- Find your way around a diff. A search box above the changed files finds text in the changes and file names across the whole diff (Enter and Shift+Enter step through the matches), N and P (or the arrows above a file) jump to the next and previous change and on into the next file, and "Ignore whitespace" hides changes that are only spacing. (#109)
- Choose what a commit holds. The Git pane's commit form lists the changed files, all ticked; untick some and only the rest are committed, the others stay as they are. (#109)

### Changed

- Run git once for identical diff requests that arrive together. The Git pane, the comparison and a focus refresh often ask for the same diff, numbers or review snapshot at the same moment; requests in flight for the same session and scope now share one result, and the next request after it finishes reads afresh. (#113)
- A session picked with @ stays where it was typed, and a message goes to every session mentioned anywhere in it ("ask @docs about this" goes to @docs). Addresses leading the message are still taken off what is sent; mentions in the middle stay as written.
- Use less CPU and GPU while little is happening. The working spinner turns as one shape a step at a time, instead of twelve bars each fading with its own animation. Animations stop in tabs behind the selected one, in the closed sidebar, and while the window is hidden. Elapsed times share one clock that re-renders a time only when its display changes (every second past a minute) and stops when it cannot be seen. Polling of diffs, Git status, comparison evidence and side-chat age pauses for tabs that are not shown and for a hidden window, and comparison evidence is polled only while a candidate works.
- Send the running turn's clock to the window on its own (a few numbers every half second) instead of the whole session info with every slash command. The full info now goes only when something in it changes, and the window keeps the same commands, options and modes when they come again unchanged, so a streaming answer no longer re-renders the whole transcript twice a second.
- Hold less in the window's memory. An edit whose old and new text pass 200,000 characters keeps only its line counts (the full change is in the Git pane). A tool's output keeps its first and last 32,000 characters instead of 100,000. Transcripts of 4 closed sessions stay loaded instead of 16. Closing the large image preview lets go of its images.

### Fixed

- Permission requests and agent questions above the composer are as wide as the composer and keep a gap above its controls.
- ⌘ and a number past the last tab selects the last tab.
- The sending session's name in a received message's header stays on one line and is cut short, instead of wrapping one character per line beside a long preview.

## [0.19.0] - 2026-12-15

An agent can hand a task to another profile, even another agent, and the delegated session shows under it like a subagent. Side chats stop talking about plan mode, sessions waiting for subagents look at rest, and Gemini CLI moves from built in to the ACP Registry.

### Added

- Delegation: an agent can hand a task to another profile, including another agent (Claude Code to Codex, for example), with the new `delegate` and `list_profiles` tools of the plyfold-mailbox MCP server. The task runs as an ordinary Plyfold session in its own worktree, remembered as the asking session's child. The tool waits up to 40 seconds by default and returns the session's final answer, branch and change counts; a longer task sends its answer to the asking session as a message when it ends. A delegated session cannot delegate further, and one session can have eight working at once.
- A delegated session shows under the session that started it, with the same card, list row and side-panel header as a subagent (the chip shows its profile and model; a finished turn reads Done). It is counted on that session's sidebar row instead of taking a row of its own, and its side panel has a composer for follow-ups.

### Changed

- Update the built-in agent adapters: Claude Code to claude-agent-acp 0.117.1 (Claude Agent SDK 0.3.341), and Codex to codex-acp 2.15.0.
- Side chats and reviewers on Claude Code no longer run in plan mode. They run in Claude Code's default mode, and the session is opened without the edit tools (Edit, Write, MultiEdit, NotebookEdit), so the agent answers questions instead of planning or asking to leave plan mode. Commands still need permission, and Plyfold still declines workspace edits in a side chat. Codex keeps its read-only sandbox.
- A run of tool calls that is still running shows its summary with the same shimmer as the working indicator; it turns gray when the run is done.
- A session that is only waiting for its subagents shows that as rest, not work. The sidebar and the tab show a still clock and "Waiting for subagents" instead of the spinner, and the transcript's indicator stops shimmering. The turn stays open, so Stop and queued messages work as before. It shows as working again once the main agent runs a tool or writes.

### Removed

- Gemini CLI is no longer built in. Google is moving its users to Antigravity, which stays built in for Gemini models. Gemini CLI can still be added from the ACP Registry (Profiles → Add agents). Profiles and sessions that use the `gemini` agent start again once it is added.

### Fixed

- A turn the agent starts on its own (Claude Code woken by a background task or an event) shows as work: "Running", "Thinking" and the time taken, like a prompted turn, and it ends with the usual turn stats. Messages sent meanwhile wait for it.
- The @ file list no longer comes back for a mention already picked, for example with the caret back right after a quoted path.
- Auto mode in a conversation or side chat no longer asks before web fetches and searches from Claude Code. Its permission requests leave out the kind of tool, so Plyfold now takes the kind and the tool name from the tool call's own announcement.
- Read a profile's models, efforts and modes from its agent again the first time the new session screen shows it in a run of the app. The pickers showed what the profile's last session reported, so a model added by a CLI or provider update did not appear until a session of that profile started.
- Keep the same gap between the model picker's search line and its first model as between its last item and the menu's edge.

## [0.18.2] - 2026-12-14

Sessions open from a saved transcript instead of the whole raw log, the database stops storing duplicated history, and the transcript describes what tool runs did.

### Changed

- Save a session's transcript once it has been built from the log, and open the session from the saved copy while the log has not grown since. The window no longer receives and parses the whole raw log each time; a release that changes how transcripts are built rebuilds them once.
- Keep images sent in earlier prompts out of the restored transcript: it refers to them by where they are in the log, and each is read when shown (or sent again). In one session the images were 44 MB of the 45 MB transcript.
- ⌘K search and the comparison review read saved transcripts too, instead of building every session from its raw log; a session searched for the first time is saved for the next search.
- Read a session's log page by page when building its transcript, letting go of what is not needed as it goes, instead of holding the whole log at once.
- Describe what a run of tool calls did (files created or edited with the lines added, commands run, tools used, background tasks finished) instead of "N tool calls". Finished background tasks now sit inside the run they followed.
- Add an "Ask in side chat" button next to Copy on each answer. It opens the side chat with that answer attached as a removable quote card above the input. The question goes out with the quote, and the transcript shows the quote as a card.
- Use what the agent said a command is for (Claude's `description`) as the title of a tool call and in the run's summary; the command itself stays in the detail.
- Fold messages received from other sessions into a framed box like tool calls: the header shows who sent it and when, with a one-line preview, and opening it shows the whole text.
- Hovering a mentioned session in the transcript shows its title, state, agent and profile, branch or folder, and last update.
- Hide the tokens-per-second figure while the agent is thinking or running a tool; it shows only while text is being written.
- Stop adding a "Reopened with session/load" note each time a session reopens, and hide it in existing histories. It named a protocol call and told the person nothing to act on.
- Choose which limit window the header shows: 5-hour, weekly, whichever has less left (the new default), or both. The new setting is `quota_summary_window`.
- Group the background task list into running tasks and a collapsible list of finished ones.
- While subagents are working, the main agent shows "Waiting for subagents" instead of "Thinking".

### Fixed

- Stop logging the same slash-command list again and again. Agents resend it (50 KB or more) every few turns, and across a long history it was a quarter of the database and of what the window loaded when a session opened. Only changed lists are logged, and a session's history now carries just the latest one. Existing logs are not rewritten.
- Stop storing the history an agent resends each time a session reopens or forks. The transcript never used it, and every reopen added a whole copy of the conversation to the database (40% of it in one real database). Opening a session also skips the copies older logs already hold.
- Keep the first and last 100,000 characters of a tool's output in the transcript, with a note of how much was left out. A single file read or test log could hold megabytes in every open session.
- Cut the database's write-ahead log back to 32 MB after each checkpoint. It kept its largest size (544 MB in one long-running app).
- Free what the ⌘K search read once the card closes, hold fewer attached-image previews, and clear a deleted session's waiting messages and quote.

## [0.18.1] - 2026-12-13

A message waiting for a busy session now shows in its pane, follow-ups no longer cut off text, and a message can go to several sessions.

### Added

- Address a message to several sessions at once (`@a @b message`), in a session's composer and on the new session screen. The agent sends one message to each, one after another.
- Show a message from another session in the recipient's pane while it waits for the recipient to finish its turn, with "Stop and send now" and "Don't deliver" buttons, like a queued follow-up. A message that is not delivered tells its sender.

### Changed

- Send a follow-up typed during a turn after the agent's next tool call, as Claude Code does, instead of at once. Sending while text is being written cut that text off. Without a tool call the follow-up waits for the turn to end.

### Fixed

- Offer sessions after an `@` typed anywhere in the message, not only at its very start. Picking one moves its address to the front, after any already there.

## [0.18.0] - 2026-12-12

Korean and Russian, a clearer start of every session, and a fix for artifacts that could not be created in older sessions.

### Added

- Open hosted Claude artifact links (`claude.ai/code/artifact/…`, `/public/artifacts/…`, `/artifacts/…`) in the browser pane, where your Claude sign-in stays. Hold a modifier key to open the system browser instead.
- Show the first prompt and a "Starting" line as soon as you send it from the new session screen, and show a stopped session's prompt with "Reopening" while it restarts, instead of an empty pane until the engine has logged the prompt.
- Start a session by sending its first message to another session from the new session screen: type `@` and pick a session, then the message.
- Add Korean and Russian localizations across the desktop UI and engine messages. They are drafts and have not been reviewed by native speakers.
- Rename a session from the context menu of its tab.

### Changed

- Open the pane menu (split right or down, even out the layout, close) with a right-click anywhere in a pane, not only on its header or when it is empty. Text fields keep the system menu.
- Keep the macOS header at its normal size when the UI scale changes, so it stays level with the window controls, and let Profiles and Settings fill the area below it.
- Show the time taken by a running turn from the moment the turn starts, updated every tenth of a second, instead of from the first update the engine sent.
- Report tokens per second over the whole turn, waits and tool calls included, in running turns and in saved history alike. Before, a running turn used the time since the first text, so the figure jumped when the turn ended.
- Keep the Plyfold mark and name beside the sidebar button in the header. The centered title shows only the focused session's repository.
- Show subagents in the sidebar as a count badge on the parent session's row instead of a list under it. The badge counts the subagents still working or waiting, and all of them once they finish. Its color shows when one needs approval. The list stays in the pane's subagent button and the side panel.
- Turn off automatic capitalization, correction and spell checking in settings, profile and other plain text fields, so an IME conversion no longer capitalizes the value.

### Removed

- Remove the warning icon on the pane toolbar that appeared when the reported model differed from the configured one. The connection test in Profiles still compares them, and the composer still shows the reported model.

### Fixed

- Commit and open in the editor from the Git pane for a session working in the repository itself, not only for worktree sessions. A commit waits until nothing is running in the checkout, like a branch switch does.
- Count each untracked file in the Git pane's changed-files number, as the diff lists them, instead of one entry per untracked folder.
- Update the macOS tab menu titles (Close Tab, Go to Tab) when the UI language changes, not only at startup.
- Let sessions created by earlier versions make Open Artifact artifacts again. Their workspace sat inside Open Artifact's home, which refuses to hold artifacts. At startup Plyfold moves a workspace that holds artifacts to `open-artifact-workspaces/`, rewriting the records that name its path, and removes the empty ones.
- Focus the rename field, with its text selected, when renaming a session or a sidebar group, including from the context menu.

## [0.17.0] - 2026-12-09

### Added

- Keep each comparison candidate's verification results and review revision in the database, so comparison evidence survives restarts. Checks and reviews are marked stale when the candidate changes.
- Comment on line ranges in the diff pane and send the comments to the agent as one review request.
- Open Git in its own overview pane (branch, upstream, pull request, commit, push, pull, discard and history) that can read the session worktree or the original checkout. The diff pane now holds only the file list and the diff viewer, and shows which range it compares.
- Authenticate HTTP / SSE MCP servers with a bearer token or custom headers, and set environment variables for stdio MCP servers. Secret values are stored in the OS keychain, and logged ACP frames mask them.
- Remember each session's model and effort across reopening and restarting.

### Changed

- Write high-frequency session events to SQLite in batches, read the macOS Keychain natively, and run profile commands off the UI thread.
- Window large diffs, file trees, commit histories, review diffs and tool output, compute line diffs with the Myers algorithm, and release the transcripts of inactive sessions from memory.
- Show a touched file's name first, with its directory beside it.
- Use platform-neutral wording for settings, credentials and the file manager in all languages.

### Fixed

- Attach dropped files to the session under the pointer, accounting for window scale and UI zoom.
- Stop file mention and directory completion from flickering or accepting stale results.

## [0.16.0] - 2026-12-08

### Added

- Inspect running and completed subagents directly in Plyfold, with live streaming transcripts, sidebar subagent trees, dedicated waiting-for-events and handback status indicators, forwarded permission requests, and stop controls.
- Consolidate session companion tools (subagents, files touched, side chat, and review) into a unified resizable right-hand side panel, with a three-mode Panel layout setting in Settings → General: Subpanel (folds everything except Git and diff, including plan and background shells, into the side panel), Hybrid (default, with pop-out to separate panes), and Legacy (independent panes and columns).
- View Markdown and local `file://` documents in a built-in pane with live reload, and answer agent questions with dedicated question cards and status indicators.
- Add Spanish, Portuguese, and French localizations across the desktop UI and engine, with a language dropdown in Settings → General.
- Show download progress (percentage, transferred bytes, and progress bar) when updating from Settings → Info, and add an "Update on next launch" option to the update restart dialog.

### Changed

- Show five-hour usage balances across all open panes in ascending agent order.
- Make tab close buttons full-height square hit targets for easier clicking.

### Fixed

- Keep new session Open Artifact workspaces outside `OPEN_ARTIFACT_HOME` while preserving existing session workspaces so Open Artifact 0.20.0 accepts them.
- Align the side column resize handle flush with the column divider.

## [0.15.1] - 2026-12-07

### Changed

- Render streaming Markdown and long conversations faster by splitting completed blocks, coalescing rapid agent and shell stream updates per frame, and reducing unnecessary UI re-renders across panes, the sidebar, and the composer.
- Stream embedded terminal output over binary channels and speed up `@` file mention search with pre-lowercased matching.
- Run Git diff and remote status queries in parallel, use a dedicated read connection with cached statements for SQLite queries, and speed up secret redaction in agent transcripts.
- Reduce desktop bundle size and idle GPU usage by removing the unused motion runtime, moving shimmer animations to composited transforms, and enabling release build link-time optimization.

## [0.15.0] - 2026-12-06

### Added

- Type `@` at the start of a prompt to select another session from the sidebar. The source agent sends the request and the recipient can reply to the original session. Received messages appear as events, and their highlighted session names open the corresponding conversations.

### Changed

- Move the plan, background tasks, and files touched into the session toolbar's More actions menu.

### Fixed

- Apply the Antigravity permission mode shown in the draft before sending the first prompt. If the mode cannot be applied, keep the prompt in the queue.

## [0.14.3] - 2026-12-06

### Changed

- Reopen long conversations faster, especially conversations with many tool updates.
- Speed up conversation search by reusing recently loaded histories and stopping once the result limit is reached.

### Fixed

- Wrap long input in the prompt composer so the field no longer scrolls sideways in narrow panes.

## [0.14.2] - 2026-12-05

### Fixed

- Keep Claude and other agent consoles hidden during background usage refreshes on Windows.

## [0.14.1] - 2026-12-05

### Security

- Require confirmation for shell commands in Side Chat Auto. File reads and Open Artifact tools still follow the existing Auto rules.
- Treat command-shaped permission requests as execution, even when the adapter labels them as reads or another operation.
- Restrict scripts and other resources in the desktop WebView with a Content Security Policy while allowing loopback Open Artifact frames.

## [0.14.0] - 2026-12-05

### Added

- Combine selected files from comparison candidates in a new worktree. The original candidates stay available for review and adoption.
- Run an independent review of each candidate and send the findings to that candidate as a revision request.
- Open a dedicated diff pane from the session toolbar. Switch between uncommitted changes and committed changes against a selected branch. Candidate diff links show all changes since the session started.
- The Git commit graph shows branch lanes, merge commits, authors, dates, branches, and tags.

### Changed

- Open review and side chat from the session toolbar's More actions menu. Use the composer to stop a running turn.

### Fixed

- The candidate summary stays in one section when the comparison refreshes.
- The Open Artifact library creates its default workspace when you create your first artifact.

## [0.13.0] - 2026-12-03

### Added

- Send follow-ups during the current turn on supported agents. Pending prompts are sent together when the agent is ready. Settings → Sessions lets you wait until after the turn instead.
- Show the five-hour balances of agent profiles in the focused pane, starting with the selected tab. Settings → General lets you choose how many balances appear, with two by default.
- Long user prompts show a 16-line preview with an option to reveal the full text. Conversation search opens the prompt when it finds a match inside.

### Changed

- Update the bundled Open Artifact runtime to 0.20.0, with an AI models menu entry and expanded Japanese translations.
- Track bundled Open Artifact updates in dedicated Dependabot pull requests.
- Support optional Developer ID signing and notarization for macOS releases.

### Fixed

- Turn statistics wrap in narrow panes and keep each number with its unit.

### Security

- Update Tauri and glib to pick up security fixes, and update `cross-spawn` to 7.1.2.

## [0.12.1] - 2026-12-02

### Added

- Pin sessions and conversations to a section at the top of the sidebar, and drag them to place them. Drag a group header to reorder the groups. Settings → Session order chooses between latest activity first and a manual order inside each group.
- The model menu scrolls when an agent offers many models, keeps Effort pinned below the list, and shows a search box once there are eight or more models.
- Each message shows when it was sent, and each answer shows when it finished. The sidebar's date dividers now mark where the day changes.
- Handing a session over and running it again ask for confirmation first.

### Changed

- A stopped session shows a power-off icon instead of a square. A session's state shows as a word only while something is going on.
- Tooltips no longer leave empty space on the right of their text.

### Fixed

- Time to first text and tokens per second are shown again for turns in a conversation you reopen.

## [0.12.0] - 2026-12-02

### Added

- Antigravity is a built-in agent. Plyfold downloads it from the ACP Registry the first time a session needs it. Gemini CLI stays built in.
- The menu beside the pane tab bar's `+` opens a session, shell, browser or artifact library.
- Right-click a tab to close it, the other tabs, or all tabs in its pane. Command+1 through Command+9 switch tabs in the focused pane, and Command+W closes the active tab.
- The header shows subscription usage limits in agent tabs for profiles with open session tabs. Usage is also available in Profiles. Codex and Claude Code support CLI sign-ins, and Antigravity supports the default CLI sign-in.
- Generate a summary of comparison candidates from their diffs and recorded check results, with links to each candidate's original diff.
- The OpenCode tab shows OpenCode Go's 5-hour, weekly and monthly usage limits through the CLI's Console sign-in.
- The composer explains permission modes in a tooltip for coding sessions and conversations.

### Changed

- Plyfold asks before restarting to apply a downloaded update. You can defer the restart and return to it from the sidebar or Settings.

### Removed

- The Motion page in Settings. Plyfold follows the system’s reduced-motion preference.

### Fixed

- Comparison checks and their results stay with the comparison when you close its tab, so they can still be saved to history when you adopt a candidate. History shows unavailable evidence and the full prompt for multiline tasks.
- New sessions use the model shown on the start screen. Antigravity holds the first prompt if it cannot switch to that model.
- The profile name field no longer capitalizes or corrects what you type.
- The message box no longer makes the conversation jump while you type.
- OpenCode profiles with a custom base URL that ends in `/messages` (an Anthropic-format gateway) use OpenCode's Anthropic provider, instead of having `/chat/completions` added to the URL.

## [0.11.0] - 2026-12-01

### Added

- Panes hold tabs, like an editor's groups. Every pane has a tab bar with a `+` button; sessions, new sessions, the browser, artifacts, Git, files and shells open as tabs, and tabs can be dragged between panes or onto an edge to split. The top bar of each pane is gone: its actions sit at the right end of the tab bar.
- Each shell is a tab of its own, in the focused pane. The browser and artifacts also open in the focused pane.
- A tab shows the agent's logo, with its status next to it while it works.
- Profiles can use an existing config directory (for example `~/.codex-work` for a work account) with `config_dir`, and launch another program than the agent's own with `command`. Both are fields in the profile editor.
- Notifications can be marked read, one by one or all at once.
- Messages in the conversation come in four kinds (plain, success, warning, error), and commits, merges, pushes, pulls and pull requests have icons of their own.
- A time divider appears in the conversation when hours pass between turns, in place of a time on every answer.

### Changed

- Corner radii of nested elements follow one rule (the outer radius is the inner radius plus the padding), and the artifact pages use the same buttons and menus.
- The profile editor drops most of its explanatory text.
- The "New session" item in the sidebar is gone; the `+` in the tab bar replaces it, and each press opens another new session.
- The spring and liquid animations (and the Motion lab) are removed. Panes, menus and popovers open without them.

### Fixed

- Dragging a pane no longer shows its preview in the wrong place.
- The message box no longer collapses to a sliver in a pane that has just been moved into a tab.

## [0.10.0] - 2026-11-30

### Added

- Open Artifact is built in. Browse and edit artifacts from the top-right toolbar or chat, and create them with agents that support stdio MCP.
- Browse past comparisons by repository, profile and the adopted run's verification outcome. Optionally record why a run was adopted and edit the reason from the history.
- Everyday Chat and Side Chat have Default and Auto approval modes. Auto handles routine operations such as opening artifacts. Side Chat can also run supported read-only commands and continues to refuse edits to the work folder.

### Fixed

- Show all choices in Antigravity questions that arrive as ACP permission requests, and send back the selected answer.

## [0.9.0] - 2026-11-29

### Added

- Show completion, failure and stop notifications for background commands and monitors reported by the agent. Results appear in the chat and the session's background task list
- Answer agent questions in the session pane using ACP forms, including Claude Code's AskUserQuestion and Codex's user-input prompts
- The Profiles screen shows recorded input tokens, output tokens and costs per profile, with totals for today, this week and this month
- Set per-profile daily token and cost limits in Profiles. When a limit is reached, the next turn uses an available fallback if configured
- Verification commands in a comparison: list the commands to check a result (tests, a type check, a build) under Settings → Repositories or right in the comparison, pick some and run them in every run's worktree. Each run shows every command's status (passed, failed, timed out, interrupted, not run), duration and output, and the results are kept with the comparison history. A pass is shown as evidence, not as a verdict on quality
- Pinch to zoom in the image preview, and collapse or reopen the file list in a wide file pane

### Fixed

- Render line breaks and LaTeX inside Markdown table cells without breaking the table layout

## [0.8.2] - 2026-11-28

### Added

- Antigravity profiles: a Gemini API key, a gateway base URL, and a separate config directory (`GEMINI_HOME`) so profiles sign in with different Google accounts. A profile with a key signs in with the key (`gemini-api-key`) when the agent asks for a login; one without uses the saved Google login. Antigravity agents added before this get the settings too

### Fixed

- Closing a pane gives its space back to the pane next to it (the one before it, or the one after it for the first), so opening a third pane and closing it again leaves the other two as they were. Before, the space was spread over the rest in proportion, which made the pane that never gave anything up larger
- The `@` file list and the `/` command list no longer stay closed for good after a click while they were open (in the message box to move the caret, or elsewhere in the app and back). They come back with the next key typed or caret move; Esc still closes them for that input

## [0.8.1] - 2026-11-28

### Added

- Antigravity works as an agent (add `antigravity-acp` from the ACP Registry). When an agent refuses a session for want of a login and offers the saved Google login (`oauth-personal`), Plyfold signs in with it and asks again, so a login made once in the CLI (`agy`) carries over

### Fixed

- Starting sessions in parallel lets you choose the model, effort and mode of each profile (one row per profile above the message box). Before, the row showed the first profile's choices only and the model could not be chosen at all
- Starting sessions in parallel opens each session's pane as soon as that session exists, not after the slowest has started
- A folder given as `~/…` (as the folder picker lists it) is recognised as a git repository, so parallel sessions are available for it
- Gemini CLI's and Antigravity's permission modes read "Accept edits" and "Bypass permissions" (like Claude Code's) instead of `auto_edit` and `yolo`, and any other unnamed mode id is shown as words
- Sending a message in a long conversation no longer throws the view far up, and the button that goes to the bottom no longer stops partway. Both came from how the view was kept in place while turns out of sight changed height: the position was corrected twice. The turn at the top of the view is now the fixed point, and the button follows the end as it moves

## [0.8.0] - 2026-11-28

### Added

- The browser pane shows its page in a native webview laid over the pane, so sites that forbid framing (claude.ai artifacts, for example) open, and sign-ins stay. It has back and forward buttons, a loading spinner and the page's title; `window.open` and links that ask for a new window open in the same pane. An address typed without a scheme gets `https://` (`http://` for this machine). On macOS and Windows; Linux keeps the framed preview for now
- A terminal button sits in the app header beside the browser's. It opens a terminal in the folder of the focused session, or in the home folder when there is none (a new session, the browser, an everyday conversation)
- The profile list of a new session has a search field: every word typed must be found in the name, the agent or the sign-in kind. ↑↓ move the choice, ⏎ settles on the first match and goes on to the message, Esc clears it

### Changed

- Effort levels are shown as words with the first letter in capitals (Medium, High, Xhigh) instead of bars, and the model in the chip is bold
- Closing the focused pane moves the focus to its neighbour in the layout (it used to go to the first pane). Opening a session, switching panes by key and closing a pane put the cursor in that pane's input at once. "New session" brings an open, not yet started one forward instead of opening a second
- "Open terminal" moved from the background shells menu to the header, since a terminal is not part of one pane's shells

### Fixed

- A long conversation no longer slows the whole window: only the turns near the view are drawn, so resizing, scrolling and typing stay smooth (150 turns took about 90 ms per frame to lay out in WebKit, now 16 ms). "Scroll to bottom" no longer stops short in a long conversation

## [0.7.1] - 2026-11-26

### Added

- Settings has a permission mode for new sessions (Settings → General). A new coding session, including each run of a comparison, starts in it when the agent has that mode; the mode chosen on the new session screen still wins, and conversations keep their own
- Queued prompts are cards with the whole text and labelled buttons. "Send now" sends one first: when idle it goes out at once, mid-turn it stops the running turn and then sends it
- A folder that is not a git repository can be used for coding sessions. The agent works in the folder itself; the new session screen says so, parallel compare is not offered, and the Git and review buttons and the Git view are left out

### Changed

- Only tool calls that follow one another share a summary. A message, thinking or a plan between them ends the group, so each summary sits where those calls happened
- Default profiles are named by their agent everywhere (the new session list, Profiles, the fallback picker, tooltips and comparison results)
- "Existing login" is now "CLI sign-in"

### Fixed

- Resizing the sidebar and the right-hand columns lays out at most once per frame, and the width is saved once the drag settles instead of on every move

## [0.7.0] - 2026-11-26

### Added

- A comparison can ask a reviewer which run to take. The reviewer reads every run's diff, time, tokens and cost, and answers in a session of its own. The comparison marks the run it names and offers it as the one to merge
- Comparisons are recorded when a run is taken: what was asked, which run was taken, and each run's time, tokens, cost and changes. They stay after the sessions are deleted, and the comparison pane lists the repository's past comparisons
- A finished session can be run again from its right-click menu with another profile, and another model where the profile offers several. The same first instruction runs in a new worktree, and the two open side by side in a comparison
- Repositories can have review rules and a default reviewer (Settings → Repositories). The rules go along with every review request, and new sessions there are reviewed by that profile from the start
- A review finding can be sent back to the reviewed session as an instruction with one click. It is queued when the session is mid-turn
- Type `!` in an empty input to enter shell mode, which runs a command in the session's folder (Esc, or Backspace on an empty input, goes back). The output appears in the conversation, can be stopped while it runs, and is sent to the agent only when you choose to
- The side chat and review columns can be resized by dragging their left edge. Double-click resets the width

### Changed

- Default profiles are named by their agent ("Claude Code", "Codex") instead of "default", with the agent's logo in the pickers
- The Japanese text is rewritten in a more technical wording (merge, fork, prompt, queue). The English and Chinese text is made consistent in terms and punctuation
- The start controls are grouped: the folder and the directory's sessions sit together on the left, the model and mode on the right. "Conversations in this CLI" is now "Sessions in this directory"
- The folder picker selects nothing right after descending into a folder with Tab: Enter confirms that folder, and the arrow keys start selecting inside it

### Fixed

- Continuing a session from the directory's sessions opens the new session as soon as its record is created, as starting a new session does
- Continuing a conversation that Claude Code is running in its background says so, with the `claude attach` and `claude stop` commands to use, instead of showing the raw RPC error
- Deleting sessions together with their worktrees no longer fails when the repository was moved or deleted, or when the worktree folder or branch is already gone
- Menus no longer show a stray scroll arrow while they open

## [0.6.4] - 2026-11-25

### Added

- Git has a history graph with local and remote branches, the current HEAD, and recent merges. Switch branches, create a branch, track a remote branch, or check out a commit from the pane
- Session terminals open in their own pane, with tabs for independent interactive shells. Tabs and shells stay open when the pane moves
- The context usage popover can compact the conversation when the agent exposes the `/compact` command
- File mentions accept relative and absolute paths, including paths starting with `~/`. Select a folder to browse its contents

### Changed

- Pane dividers follow the pointer without a spring during resizing. Tool calls share a collapsible group within each turn
- Effort selections are remembered per profile and session, and the Default choice has its own indicator
- The ACP Registry shows agent logos before installation, and the profile list keeps names, authentication and session counts on one line
- The trash sits above Profiles and opens a confirmation menu before permanently deleting sessions. Worktrees can be kept
- The composer uses the same send button styling before and after a session starts, and conversation text can scroll between the controls above it

### Fixed

- Sending the first prompt opens the new session as soon as its record is created
- In-progress tool calls update their fractional elapsed seconds, and the token rate is shown as unavailable while the agent is thinking
- Text between tool calls keeps its place in the turn. Answer actions appear on the final response

## [0.6.3] - 2026-11-25

### Changed

- Side chats keep their history when closed and across app restarts, and can be cleared and started again from the main conversation
- Long transcripts avoid unnecessary rendering and layout work when resizing panes

### Fixed

- The Git view detects when a worktree has switched branches and compares its current contents with the original repository, while protecting session-specific actions

## [0.6.2] - 2026-11-24

### Changed

- The new-session composer groups the start modes, workspace and worktree choice more clearly, and hides context usage until a session is running
- Streaming transcript updates are batched, completed tool rows are memoized, and Git diff polling runs less often while agents work

### Fixed

- Starting a worktree session in a newly initialized repository without commits now explains that worktree must be turned off

## [0.6.1] - 2026-11-23

OpenCode profiles can now use a key or a custom provider, and a conversation no longer shows the Git view.

### Profiles

- OpenCode profiles can use a key and a custom provider (base URL + key), like the other agents. A custom provider is written as a `plyfold` provider in `opencode.json` under the profile's directory; the key is not in the file, which names the environment variable it arrives in (`{env:OPENCODE_PROVIDER_KEY}`). A profile with a model of its own gets one too, since OpenCode names models `<provider>/<model>`

### Fixed

- An isolated OpenCode profile now separates its configuration from the usual one. The directory was passed as `XDG_DATA_HOME`, which only moves the sessions and the log: OpenCode still read `~/.config/opencode`, so a provider set up there reached every profile and the profile's own `opencode.json` was ignored. It is passed as `XDG_CONFIG_HOME` (where OpenCode looks for `opencode/opencode.json`)
- An everyday conversation and a side chat no longer open a Git view (⌘⇧D, or a Git pane kept in the layout from a coding session). Their folder is not a repository, and git walked up from it to the repository around the state directory, so the pane listed an unrelated repository's changes. The engine refuses `diff`, `git_info` and `worktree_status` for them, the shortcut leaves them out, and a pane already showing one says so
- `url` is updated to 2.5.9, which no longer overflows the stack on a deeply nested `blob:` URL (RUSTSEC-2026-0592)

## [0.6.0] - 2026-11-21

Agents working together: another agent reviews each turn's diff, a session can be handed over to another agent, MCP servers are set up once for every profile, and ACP Registry agents that ship as binaries can be added. Key fallback now moves only to keys billed by use, and a prompt stopped by a limit is sent again when the limit lifts.

### Profiles

- Agents from the ACP Registry that ship as binaries can be added: this system's build is downloaded over https, checked against the registry's sha256, and unpacked under `<state>/agents/<id>/<version>` (.tar.gz, .tar.bz2, .tar.xz, .zip, or the program itself); the program must lie inside that folder. One without a checksum, or without a build for this system, is listed with the reason and not added. Removing the agent removes its files, and updating replaces the older version
- Shared MCP servers: Settings → MCP sets up servers once for every profile (`[[mcp]]` at the top of config.toml). A profile's own server with the same name is used in its place. They reach sessions started or reopened afterwards
- A profile can name the model to use (Profiles → Model). For Claude Code it is used for every choice in the model menu and for helper agents, so a custom provider that accepts only its own model names works; Codex gets it in its config.toml and Gemini CLI in GEMINI_MODEL

### Sessions

- Resume when a limit lifts (Settings → Sessions, on by default): a prompt stopped by a rate or usage limit, with no fallback profile to move to, is sent again with the same key when the limit lifts. The time comes from the message (an epoch after a bar, "try again in 4 days 21 hours", "resets 3pm (Asia/Tokyo)", "try again at Nov 22nd, 2026 3:52 PM"); without one it is tried after 30 minutes (90 seconds for a per-minute limit). The pane shows when, with Resume now and Cancel; a prompt from you, stopping the session or turning the setting off drops the wait, and the same prompt is given up after six limits in a row. A stopped session is reopened to resume
- Hand over: a session's menu (H) hands its work to another profile in the same workspace. The current agent is asked for a handover note (what was asked, done and left; up to three minutes), then stopped; a new session with the same title starts there with the instructions so far, the note, and the diff, and carries on. It takes the old session's pane; the old session keeps its record, and a failure is told on it
- Review: a session can name a profile that reviews its diff after each turn (the button in the pane header). When a turn ends normally with a diff not reviewed yet, that agent gets the instruction behind the turn, the files changed and the diff, and lists problems as `path:line — problem — fix` in a column at the pane's right edge. It works read-only (its own read-only mode where it has one, and every permission request declined), carries on one conversation so it mentions earlier problems only while they are unfixed, and can be asked about its findings. A diff that arrives while it is still answering is reviewed when it is done

### Changed

- Key fallback moves only to a profile that uses an API key or a custom provider. A profile that uses the CLI's own sign-in or a subscription token can no longer be a fallback: moving between subscriptions when one hits its limit may break the provider's terms. The profile editor lists only profiles that qualify and says why, and saving another kind of fallback is refused

### Fixed

- On Linux, starting from a desktop launcher uses the login shell's PATH, so agent CLIs set up there are found. The shell is `$SHELL`, or the one in `/etc/passwd`, or `/bin/bash`. A PATH kept in the state directory (`login-path`) is used for this start even when it is old, so the start does not wait on the shell. The shell is read again in the background and the file is written for the next start, so a CLI installed today is found the next time the app opens. A shell that did not answer is not kept. Directories that exist are added on every launch: `~/.local/bin`, `~/.cargo/bin`, `/usr/local/bin`, `/snap/bin`, `~/.bun/bin` and `~/.volta/bin`

## [0.5.0] - 2026-11-19

Running in parallel: one prompt to several agents side by side, a task queue that runs a set number at a time, and moving on to another key when one hits its limit. Everyday conversations can do what a chat on the web does.

### Conversation

- Everyday conversations allow more, like a chat on the web: besides searching and fetching from the web, they may load skills, keep a task list, ask helper agents, think, and read, search and write files inside their own folder. They still run no commands and use no files outside their folder
- A conversation that is answering says "Answering" rather than "Working"

### Sessions

- A task queue: the new session screen can add a prompt to the queue instead of starting it. Queued prompts start in order, each as a session with the profile, repository and worktree choice they were queued with, while fewer sessions than "Run at once" (Settings → Sessions, 2 by default) are working. The queue sits at the top of the sidebar, where a task can be started now or removed; one that could not start says why and waits. It is kept across restarts
- Compare: on the new session screen, turn on Compare and pick 2 to 4 profiles. Each gets the same prompt in a worktree of its own (with the repository's setup and a port of its own) and they open side by side. Their headers get a compare button that opens a pane with each one's state, time, tokens, cost and changes; "Merge this one" commits what is left and merges it into the original branch, and the others can then go to the trash together

### Profiles

- Key fallback: a profile can name another profile of the same agent to continue with when its key hits a rate or usage limit (Profiles → "When the key hits a limit"). The session switches to it, carries the conversation over (an isolated profile's conversation files are copied to the other), and sends the prompt again. A chain stops at a profile the prompt already tried, and an answer that only talks about rate limits does not switch

## [0.4.1] - 2026-11-19

MCP servers per profile, a port of its own for each session, renamable sidebar groups, the agent's thinking as Markdown, and fixes (a new session under its repository, a steady context meter, the sidebar button and Esc in full screen).

### Sessions

- An MCP server address must be https://; plain http:// is accepted only for a server on this machine (localhost, 127.0.0.1, ::1), since the traffic carries the conversation
- A profile can list MCP servers: a local command (stdio), or an HTTP or SSE address. They are passed when a session starts, is reopened, or is forked. HTTP and SSE go out only when the agent says it supports them, and a command that cannot be found is left out; the conversation names each server that was not passed. Headers and environment values for those servers are not stored
- Sidebar groups can be renamed: double-click a group's name, or the pencil that shows on hover (Enter keeps, Esc cancels, an empty name goes back to the default). A repository's name is kept with its other settings, and can also be set in Settings → Repositories; the conversations group's in the app settings. Groups now follow the repository's path, so two repositories with the same folder name are two groups (the path shows on hover)
- Each session gets a port of its own for dev servers, kept for its lifetime (3101 to 3999, one no other session has and nothing listens on): agents start with `PORT` and `PLYFOLD_PORT` set to it, and so does the worktree setup script (`PLYFOLD_PORT`). Sessions side by side no longer fight over 3000, and an empty preview lists the ports of the sessions on screen


### Conversation

- The agent's thinking is shown as Markdown like its answers (lists, emphasis, code, headings), still small and muted

### Fixed

- The context meter no longer drops to 0% and back while an answer streams: an agent that reports 0 at the start of each message keeps the last real figure
- A new worktree session (and a conversation opened from the CLI) no longer shows under "No repository" in the sidebar until the next start: the screen kept the record it was first told about, made before the repository and worktree were set
- On macOS in full screen, where the window buttons are hidden, the sidebar button moves to the left edge of the header instead of keeping their space
- On macOS in full screen, Esc closes what it closes (menus, the find bar, previews) without also leaving full screen; ⌃⌘F or the window button leaves it

## [0.4.0] - 2026-11-18

Updates from inside the app, a trash for sessions, per-repository worktree setup and permission rules, finding messages, a touched-files pane, and security fixes from a dynamic review.

### Fixed

- Opening a conversation the CLI already has no longer fails in a folder that is not a git repository: it opens in the folder itself, as it also does when the new session screen is set to work in place

### Security

Fixes from a dynamic review that reproduced each finding of a static review:

- Git: Plyfold's own git calls turn off what a repository's config could make them run (the file system monitor, external diff and text conversion), so viewing a diff or searching files no longer runs it. Before running git in a worktree, Plyfold checks that its `.git` still points at the repository; an agent that replaced it to point git at a directory of its own is refused. A worktree folder deleted from inside no longer moves its session to the repository itself. A branch named like an option is not pushed
- Permissions Plyfold answers itself (conversations, side chats, Settings → Repositories) are allowed only once, never from now on; a request that carries a command counts as one whatever the agent labels it; reads and searches are allowed only inside the conversation's folder or the repository; unknown kinds are not allowed. A conversation's mode can no longer be changed through the older mode call, and a conversation whose agent has no mode that asks says so
- Images are read only when their bytes are an image, from a regular file and up to the limit, so a link named like an image cannot read out another file, a pipe or a device
- An agent line over 64 MiB closes the connection instead of growing memory without end
- `plyfold.db` and `config.toml` are readable by their user only
- A profile name in a hand-written `config.toml` cannot leave the profiles folder, and a profile's files are never written through a link
- Developer tools: `plyfold-probe` no longer reads `probe.toml` from the current directory and applies `--permission reject` to file reads and writes; the mock agent is swapped in only in debug builds

### Sessions

- Deleting a session moves it to the trash at the end of the sidebar: the agent stops and its panes close, but the record, the conversation and the worktree stay, so Restore puts it back as it was. Deleting for good (one session, or Empty trash) asks whether the worktree and branch go too. Records left in the trash for 30 days are deleted at the next start; their worktrees are kept
- The repository picker on the new session screen has a button beside the path that opens the system's folder chooser (Finder, File Explorer), starting from the folder typed in
- Settings → Repositories: per repository, files to copy into every new worktree (untracked ones such as `.env`), a setup script run in it before the agent starts (in your login shell; its outcome and, on failure, its last output appear in the conversation), and the kinds of tool calls always allowed without asking (reading and searching, editing files, running commands, fetching from the web), whichever agent asks
- Switching a session to a mode that does not ask also answers the permission requests it is waiting on: bypass permissions (Claude Code), full access (Codex) and YOLO (Gemini CLI) allow all of them, accept-edits modes allow file edits. A note in the conversation says how many were allowed

### Platforms

- Updates from inside the app: the installed app looks for a newer version a little after it starts and every six hours, and the sidebar offers to update; Settings → Info checks on demand. Updates are verified against the release's signature before they are installed, then Plyfold restarts. A development build never updates
- A development build (`npm run tauri dev`) keeps its sessions in a `dev` folder of its own (the database, worktrees, conversation folders and attachments), so running it beside the installed app no longer mixes their sessions. Profiles and settings stay shared. `PLYFOLD_DATA_DIR` sets the folder

### Panes

- The touched-files pane steps to the previous or next file with ← and →, or the buttons beside the file name, which also show where it is (2 / 5)
- Touched files open as a pane beside the session instead of a menu: the files it read or edited in a list, and the picked one's contents beside it (text with line numbers, or the image). Show in Finder (File Explorer on Windows), open in the editor and copy the path are buttons above the contents. ↑ and ↓ move through the list

### Conversation

- ⌘K also finds messages: with two or more characters it lists the user messages, answers and commands that match, and opens the session on the match. ⌘F (Ctrl+F on Windows and Linux) finds in the open conversation, with a count, previous and next, and the match highlighted (#28, by tikipiya)
- Images in an answer that are files on this machine (a path relative to the session's folder, an absolute path or a `file:` URL) or embedded in it are shown as square thumbnails; images one after another line up as a gallery. Images on the web are still not fetched and stay links
- The image preview steps through the other images of the same answer or message (← and →, or the buttons at the sides), with a counter
- Numbers of a numbered list in an answer sit inside the text column instead of sticking out past its left edge

## [0.3.0] - 2026-11-18

Agents from the ACP Registry, a one-line install, and builds for Intel Macs and Linux (preview), for macOS, Windows 10/11 (x64) and Linux (x64).

### Agents

- Agents from the ACP Registry: Profiles → Add agents lists the agents that speak ACP; the ones started through npx or uvx (Qwen Code, Kimi Code, GitHub Copilot, Cline, Auggie and more) can be added, updated to the registry's version and removed. They run with their default profile, with the name and icon they come with. Agents shipped only as binaries are listed but cannot be added yet
- The mock agent used by the tests is no longer offered as a built-in agent

### Conversation

- A turn's numbers (speed, tokens, time) sit beside the copy button under its last answer instead of on a row of their own; a turn with no answer text keeps the row
- The scroll-to-bottom button materializes in place (from nothing, slightly small and out of focus) instead of sliding up; when new output arrives below while it is shown, its dot pops in and the arrow dips once
- A turn that used no tokens at all (a command the agent answers itself, such as `/usage` or `/context`) shows no stats row under it; a stop or an error still does

### Fixed

- On macOS the window buttons sit centred in the header, level with the sidebar button, and a little further from the edge
- On Windows the app no longer opens a Command Prompt window beside itself
- Windows and Linux draw thin, rounded scrollbars on a transparent track instead of the system's grey bars
- A button the liquid pulls on stretches by a few pixels at most, and rows inside menus no longer move, so a wide row (the effort row) does not stick out past its menu; the effort submenu grows out of its chevron

### Platforms

- One-line install and update: `install.sh` for macOS and Linux, `install.ps1` for Windows. They fetch the newest release, check its checksum and install it without the warnings an unsigned download gets
- The macOS app bundle is signed ad hoc as a whole, so a downloaded copy is no longer reported as damaged; macOS offers Open Anyway instead
- Releases are built and published by GitHub Actions when a version tag is pushed: a universal `.dmg` for Apple silicon and Intel Macs, the Windows `.exe` and `.msi`, and the Linux AppImage and `.deb`, with checksums and install steps in the notes (see `docs/releasing.md`)
- Linux (preview): AppImage and `.deb` packages, API keys in the Secret Service (GNOME Keyring, KWallet), the distribution's name in Settings → Info, and WebKitGTK's DMA-BUF renderer turned off by default (it draws a blank window on some GPUs)

## [0.2.0] - 2026-11-18

Side chats, everyday conversations and a Git pane, for macOS (Apple Silicon) and Windows 10/11 (x64).

### Sessions

- Open a conversation the CLI already has, from the new-session screen, in its own worktree. Gemini CLI has no conversation list
- Everyday conversations: choose Conversation on the new session screen to talk without a repository. Each runs in a folder of its own, may search and read the web, and does not edit files or run commands (the agent is put in a mode that asks, and Plyfold declines). They are grouped apart from the repositories in the sidebar. Their mode cannot be changed (a mode that acts without asking would get past the policy), so they have no mode picker
- Side chat (⌘J, or the button in the pane header): ask about a session without adding to its conversation, even while it works. It is a read-only fork in the same workspace; edits and commands are declined, answers can be added to the main input, and closing it clears it. Gemini CLI cannot fork

### Git

- Git and the changes are one pane, opened next to the session from its header (⌘⇧D): the branch, its base and upstream, fetch, push and pull, the pull request and the commits sit above the changed files, with the diff beside them (in a narrow pane, a file's diff takes the list's place). The column is resizable. The separate Git menu and the full-window changes screen are gone
- A worktree removed outside Plyfold no longer breaks the Git pane: the session continues in the original repository
- A session working in the repository itself also shows its uncommitted changes (against HEAD). Commit, merge and discard stay with worktree sessions

### Composer

- Model and effort share one chip and one menu: the models, then Effort › with the levels in a submenu
- Web searches and page fetches read better: a search lists its hits as links (title and site, opening in the browser), a fetch shows the page as a link and the agent's answer as Markdown, each with its own icon
- Math in messages is typeset with KaTeX: `$…$`, `$$…$$`, `\(…\)` and `\[…\]` (`$$` may run into the formula across lines; code is left as written; a formula KaTeX cannot read is shown as typed)
- Sent messages that start with a slash command show it in blue in the conversation too
- Slash commands: a whole command at the start of the message turns blue, its input hint shows faintly after it, and values its argument can take (from the hint's `[a|b]` choices, or the session's models for `/model`) are offered as you type; ⇥ takes one
- Queued messages can be edited in place (the pencil, or double-click). While one is being edited it is not sent, nor anything after it; saving sends it if the agent is idle. The side chat queues messages typed mid-turn too

### App

- The working indicator is a twelve-bar spinner

### Fixed

- A turn cut off by quitting the app (or the agent exiting) no longer looks like it is still generating after the next start; it ends as interrupted
- After a pull request is merged on the host and its branch deleted there, the branch's commits are no longer shown as unpushed

## [0.1.0] - 2026-11-17

The first release, for macOS (Apple Silicon) and Windows 10/11 (x64; new, please report what doesn't work).

### Agents and profiles

- Runs Claude Code, Codex, OpenCode and Gemini CLI over the Agent Client Protocol, with pinned adapter versions; other ACP agents can be added in `config.toml`
- Several profiles per CLI: the CLI's existing login, an API key, or a custom endpoint (base URL plus key). Keys live in the macOS Keychain (the Credential Manager on Windows) and reach the agent only as environment variables
- Optional separate config directory per profile, so sessions with different keys can run at the same time
- Connection test per profile, and the model the API actually answered with shown next to the configured one
- Usage over the last 30 days per profile on the new session screen

### Sessions

- One git worktree per session (or work in place), sessions grouped by repository with their status
- Transcript with messages, thoughts, tool calls, inline diffs, the agent's plan, token counts, speed and cost where reported
- Permission requests in the pane, in the sidebar and as notifications
- Messages typed mid-turn are queued; images and files can be attached; `@` picks files from the working directory; `/` completes the agent's slash commands
- Model, effort and mode pickers (⇧⇥ cycles the mode); stop a turn; sessions can be reopened later
- Fork a session from its sidebar menu. The new session keeps the conversation, in its own worktree or, once the source agent has stopped, in the same workspace. A shared worktree is removed only with the last session that uses it

### Layout

- Free pane layout: split in any direction, resize, drag sessions from the sidebar and panes by their header, swap and move panes; closing a pane gives its space to its neighbours
- Preview pane for dev servers and other pages
- Collapsible, resizable sidebar; ⌘K search; changeable keyboard shortcuts

### Git

- Changes view built from git, with commit, merge into the original branch, discard and opening the worktree in an editor; open it from the pane header, ⌘K, the Git menu or ⌘⇧D
- Per pane: the branch, how far it is ahead of its base and its upstream, its commits, fetch, push, pull and pull requests via `gh`

### App

- The Plyfold logo: a P made of two panes, one with a folded corner, as the app icon and in the app
- English, Japanese and Simplified Chinese
- Settings for display size, reduced motion, notifications, defaults for new sessions and more
- Spring-based motion modelled on SwiftUI, with a fade-only mode for Reduce motion

[0.36.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.36.0
[0.35.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.35.1
[0.35.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.35.0
[0.34.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.34.0
[0.33.2]: https://github.com/Tettu0530/plyfold/releases/tag/v0.33.2
[0.33.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.33.1
[0.33.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.33.0
[0.32.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.32.1
[0.32.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.32.0
[0.31.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.31.0
[0.30.3]: https://github.com/Tettu0530/plyfold/releases/tag/v0.30.3
[0.30.2]: https://github.com/Tettu0530/plyfold/releases/tag/v0.30.2
[0.30.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.30.1
[0.30.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.30.0
[0.29.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.29.1
[0.29.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.29.0
[0.28.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.28.1
[0.28.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.28.0
[0.27.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.27.1
[0.27.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.27.0
[0.26.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.26.1
[0.26.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.26.0
[0.25.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.25.1
[0.25.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.25.0
[0.24.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.24.0
[0.23.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.23.0
[0.22.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.22.0
[0.21.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.21.1
[0.21.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.21.0
[0.20.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.20.1
[0.20.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.20.0
[0.19.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.19.0
[0.18.2]: https://github.com/Tettu0530/plyfold/releases/tag/v0.18.2
[0.18.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.18.1
[0.18.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.18.0
[0.17.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.17.0
[0.16.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.16.0
[0.15.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.15.1
[0.15.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.15.0
[0.14.3]: https://github.com/Tettu0530/plyfold/releases/tag/v0.14.3
[0.14.2]: https://github.com/Tettu0530/plyfold/releases/tag/v0.14.2
[0.14.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.14.1
[0.14.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.14.0
[0.13.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.13.0
[0.12.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.12.1
[0.12.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.12.0
[0.11.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.11.0
[0.10.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.10.0
[0.9.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.9.0
[0.8.2]: https://github.com/Tettu0530/plyfold/releases/tag/v0.8.2
[0.8.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.8.1
[0.8.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.8.0
[0.7.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.7.1
[0.7.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.7.0
[0.6.4]: https://github.com/Tettu0530/plyfold/releases/tag/v0.6.4
[0.6.3]: https://github.com/Tettu0530/plyfold/releases/tag/v0.6.3
[0.6.2]: https://github.com/Tettu0530/plyfold/releases/tag/v0.6.2
[0.6.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.6.1
[0.6.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.6.0
[0.5.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.5.0
[0.4.1]: https://github.com/Tettu0530/plyfold/releases/tag/v0.4.1
[0.4.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.4.0
[0.3.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.3.0
[0.2.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.2.0
[0.1.0]: https://github.com/Tettu0530/plyfold/releases/tag/v0.1.0
