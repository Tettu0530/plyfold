# Roadmap

Plyfold is a local desktop app for running the same task with different coding agents, profiles, and models, then deciding which changes to adopt. Git worktrees, ACP sessions, verification commands, and independent reviews are already available. The next releases should connect those features so people can inspect what changed and recover the evidence behind a decision. See the [roadmap tracker](https://github.com/Tettu0530/plyfold/issues/117) for progress and the [changelog](CHANGELOG.md) for shipped work.

## Phase 1 — Preserve comparison evidence (shipped in 0.17.0)

- Keep candidate reviews, reviewed diffs, and verification results across app restarts. [#104](https://github.com/Tettu0530/plyfold/issues/104)
- Attach evidence to the candidate revision and show when it needs to be refreshed. Exclude stale verification from the evidence presented for adoption. [#105](https://github.com/Tettu0530/plyfold/issues/105)

Reopening a comparison restores its evidence, and editing a candidate marks outdated evidence as stale.

## Phase 2 — Review and combine changes

- Comment on diff lines and send selected findings as one revision request (shipped in 0.17.0). [#106](https://github.com/Tettu0530/plyfold/issues/106)
- Show per-turn changes. Add rollback only where workspace restoration can be coordinated with the provider conversation. [#107](https://github.com/Tettu0530/plyfold/issues/107)
- Compare two candidates directly and extend file composition to selected hunks, with conflict previews. [#108](https://github.com/Tettu0530/plyfold/issues/108)
- Add cross-file diff search, hunk navigation, whitespace controls, and selective staging in the Git pane. [#109](https://github.com/Tettu0530/plyfold/issues/109)

## Phase 3 — Repeat comparisons and review their outcomes

- Link GitHub PRs and let users send selected check failures or review comments to a session. [#110](https://github.com/Tettu0530/plyfold/issues/110)
- Save repeatable comparison templates and record actual models, fallbacks, costs, and verification outcomes. [#111](https://github.com/Tettu0530/plyfold/issues/111)
- Compare local previews at the same route and collect screenshots, diff links, checks, and adoption reasons in a local report. [#112](https://github.com/Tettu0530/plyfold/issues/112)

## Performance and the path to 1.0

- Measure diff latency and Git process counts with several candidates, then share duplicate requests and load patches on demand. [#113](https://github.com/Tettu0530/plyfold/issues/113)
- Measure long-session reopen and search, then page transcripts and index cross-session search. [#114](https://github.com/Tettu0530/plyfold/issues/114)
- Limit concurrent verification and add serial runs for timing comparisons. [#115](https://github.com/Tettu0530/plyfold/issues/115)
- Stabilize data formats and migrations. Verify accessibility, updates and recovery on real macOS, Windows, and Linux systems. Review credential handling and track distribution signing separately from updater signatures. [#116](https://github.com/Tettu0530/plyfold/issues/116)

Plyfold Remote opens your sessions from a phone or from Plyfold on another of your computers, over your own network ([docs/remote.md](docs/remote.md)). A host without a window, for servers and for work that goes on with the app closed, is next. A hosted service, accounts, native mobile apps, and a general automation dashboard are outside the 1.0 scope.

## Future exploration

- Plugins, in steps (details in [docs/plugins.md](docs/plugins.md#later-steps-not-in-this-design)):
  - 0.21: declarative plugins (slash commands and API providers), `.plyfold-plugin` packages, official plugins released from their own repository.
  - 0.22: transforms in the workflow sandbox, for provider usage and models, verification reports, model prices and candidate ordering.
  - 0.23: hooks on turn end, before merge, session creation and comparison end, with a few declared permissions.
  - Later: integrations with network access per host (issues, CI status, notifications), and views drawn from data (a side panel tab, tab status, diff annotations).
