# Example plugins

Copy a folder into Plyfold's plugin folder (Plugins → Manual install → Open folder) or into a repository's
`.plyfold/plugins/`, then press Reload. See [docs/plugin-guide.md](../../docs/plugin-guide.md) for how to write one.

- `release-notes`: a `/release-notes [tag]` slash command.
- `cargo-test-report`: reads `cargo test` output into counts and failures in Compare.
- `lint-after-turn`: after a turn that changed files, runs the repository's lint check and sends any problems to
  the agent (a hook).
- `slack-on-turn-end`: posts to a Slack channel when a turn ends (a hook that reaches `hooks.slack.com` with a
  webhook URL kept as a secret).
- `claude-context`: reads Claude Code's `/context` answer into the context breakdown under the context meter (a
  context reader, schema 6).
- `github-issues`: lists a repository's open issues in the new session draft (From an issue), to start a session
  or a comparison from one (a source that reaches `api.github.com`).
- `vivid-themes`: two color themes for Settings → Appearance (schema 7).

Official plugins, such as the OpenKodo provider, are released as packages from
[plyfold-plugins](https://github.com/Tettu0530/plyfold-plugins).
