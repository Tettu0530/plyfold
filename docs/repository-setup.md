# Repository setup for new worktrees

A repository can tell Plyfold how to prepare the worktree of each new session with two optional files at its root.
Both are meant to be committed, so everyone who opens the repository in Plyfold gets the same setup.

- `.plyfold.yaml`: setup commands, the default start branch, and the default checks for comparisons
- `.worktreeinclude`: untracked files (such as `.env.local`) copied from the repository folder into each new worktree

The Repositories screen still works and is kept on your machine only. When both are present, a new worktree gets the
files listed there, then the files from `.worktreeinclude`, then the setup script from there, then the setup
commands from `.plyfold.yaml`.

## `.plyfold.yaml`

```yaml
# Commands run one after another in each new worktree, before the agent starts
setup:
  - npm ci
  - cp -n .env.example .env.local

# The branch a new session starts from when none is picked
start_branch: origin/main

# Commands a comparison runs in every candidate
checks:
  - npm test
  - npx tsc --noEmit
```

Every key is optional.

| Key | Value | Used for |
|---|---|---|
| `setup` | A list of shell commands (or one command) | Run in each new worktree, in order, from the worktree's root, in your login shell. They stop at the first failure. Each command may run for up to 15 minutes. |
| `start_branch` | A branch name (`main`, `origin/main`) | The start branch picked by default for a new session. When the branch does not exist, the usual default is used (the remote's default branch, else the branch checked out in the folder). |
| `checks` | A list of shell commands | The checks a comparison offers. Checks saved in Repositories (or added in a comparison) take precedence. |

The commands get `PLYFOLD_REPO` (the repository folder), `PLYFOLD_WORKTREE` (the new worktree) and, when the session
has one, `PLYFOLD_PORT`.

### Syntax

Plyfold reads a small part of YAML: top-level keys with a plain or quoted value, a list written as `- item` lines
under the key, or a one-line list in brackets (`[a, "b c"]`). Comments start with `#`. Quote a command that starts
with a character YAML treats specially, or that contains ` #`. Block scalars (`|`, `>`), maps and anchors are refused
with an error that names the line. Unknown keys are ignored with a warning in the session, so a file written for a
newer Plyfold still loads.

### Allowing the setup commands

The setup commands come with the repository, so Plyfold never runs them without asking. The first time a session in
the repository gets a new worktree, the session shows the commands and waits for "Run and remember" or "Skip". The
agent starts after that choice.

- "Run and remember" runs them and remembers the list for this repository. Later worktrees run the same list without
  asking. When the list changes, it is asked about again.
- "Skip" starts the session without running them.
- When several sessions start together (a comparison), allowing the list in one session lets the others go ahead too.
- Sessions started by a workflow or by delegation do not wait for an answer: they skip a list that was not allowed yet.
- The `plyfold` CLI never runs a list that was not allowed: it prints the commands and skips them.

Approvals are kept in `setup-approvals.json` in Plyfold's state directory.

A pull request from a fork is different: its author may be anyone, and commands such as `npm ci` run what its files say.
A session that starts from one (`pull/<number>`) shows all the commands that would run, the setup script of the
Repositories screen included, and asks "Run this time" or "Skip", also when they are allowed for the repository. The
answer is not remembered. Sessions started by a workflow or by delegation skip them.

### Progress and failures

While the commands run, a bar above the message box shows which one is running. When one fails (or runs past the
limit), the bar shows the command, its last output and a Rerun button, and the transcript keeps a note with the same
details. A failed setup does not stop the session. To run the commands again later, choose "Rerun setup" in the
session's right-click menu in the sidebar.

A file that cannot be read is reported in the session, and its setup commands do not run.

## Trusting a repository

A repository's own Git settings and hooks can run programs on your computer. A clone brings none, but a folder that
came with its `.git` may. When you choose such a folder, Plyfold lists what it found and asks whether you trust the
repository. Until you do, Plyfold runs no git in it apart from reading its settings and listing its files. Your own Git
settings are not asked about.

Repositories inside it count too, whether they are submodules or not, and so does another repository that its settings
make git work in. A settings file it includes is listed when that file is missing or can change with a pull.

You are asked once per repository. One in which you started a session while it brought no programs is trusted too, so
hooks you set up later work without a question. Phones, agents and workflows cannot trust a repository.

## `.worktreeinclude`

```gitignore
# Local settings that git ignores
.env.local
apps/*/.env.local

# Development certificates, at any depth
*.pem
!test-fixtures/**/*.pem
```

`.worktreeinclude` uses gitignore syntax:

- A line is a pattern; blank lines and lines starting with `#` are skipped
- `!` takes back a file an earlier pattern included
- A trailing `/` matches folders only; everything inside an included folder is copied
- A `/` at the start or in the middle anchors the pattern at the repository root; otherwise it matches at any depth
- `*` and `?` match within one path segment, `[...]` matches one character from a set, and `**` matches any number of
  folders

Only files git does not track are copied (tracked files are already in the worktree). A file the worktree already has
is left alone. The copied files are listed in the session.

## Starting from a GitHub link

In a new session, open the Repository row and choose the GitHub button beside the path. It lists the open issues, pull requests and branches of the repository the folder is a clone of; the arrow goes to your other repositories. Listing your repositories needs the GitHub CLI signed in (`gh auth login`); typing `owner/repository` or pasting a link does not.

| Link | The session starts from |
|---|---|
| Repository | The default branch |
| Branch (or a file in it) | That branch |
| Pull request | The pull request's changes. Work on one from a fork is merged into the default branch, as its own branch is not in the repository |
| Issue | The default branch, with the issue's title, text and link in the message box |

- A repository you already have is used as it is when its `origin` leads to the same place and it is in the folder for clones or has been used in Plyfold. Otherwise it is cloned to `~/Plyfold/<owner>/<repository>`; Repositories → All repositories changes the folder.
- Nothing is sent to an agent until you send it. Text from an issue may be written by anyone, so read it first.
- Private repositories use the Git sign-in or SSH key already on this computer, and Plyfold keeps none. If a clone is refused, run `gh auth login` and `gh auth setup-git` in a terminal.
- Issues and pull requests are read with `gh` when it is signed in, else from GitHub's public API.
- A lock file such as `package-lock.json` or `uv.lock` makes Plyfold suggest a setup command. It is saved, and run in each new worktree, only when you choose "Add to setup".
- Links work for github.com, and clones are made on the computer you are using, not on a linked one.
