# Plyfold Server

`plyfold server` runs Plyfold without a window, on a Linux machine (x64 or ARM64) or a Mac. You use it from Plyfold on another computer or from a phone, through [Plyfold Remote](remote.md). The published program is for Linux; on a Mac, use the app or build it from source.

## Install (Linux)

```sh
curl -fsSL https://raw.githubusercontent.com/Tettu0530/plyfold/main/install.sh | sh -s -- server
plyfold server install
```

The first line puts the program in `~/.local/share/plyfold-server` with a link in `~/.local/bin`, after checking it against `SHA256SUMS.txt`. It needs glibc 2.35 or newer (Ubuntu 22.04, Debian 12, Fedora 36), no desktop and no root. You also need `git`, and the agents you want to use, signed in as the same user.

The second line runs the server as a systemd service of your user, which starts again after a crash and starts with the machine. If your user's services may not run while you are logged out, it says which command allows that. Run it in a login of that user (such as SSH), not through `su` or `sudo`.

```sh
systemctl --user restart plyfold-server     # after an update or a change to config.toml; ends work in progress
journalctl --user -u plyfold-server -f      # its log
plyfold server uninstall                    # stops it and removes the service; sessions and settings stay
```

To update, run the first line again, then restart. The running server stays on the earlier version until then.

## Build

```sh
(cd apps/desktop && npm ci && npm run build)      # the page that phones open
cargo build --release -p plyfold-cli --features page
```

Without `--features page` it needs no Node and works for linked computers; a phone then gets a message in place of the page.

## Use

```sh
plyfold server run            # without the service: until Ctrl-C or SIGTERM
plyfold server status         # how it is reached, where keys are kept
plyfold server pair           # address, QR code and code; then asks before the device gets in
plyfold server devices
plyfold server approve <id>   # a waiting device, or another access for a phone
plyfold server remove <id>
```

All of them take `--state-dir`. [Tailscale](https://tailscale.com) has to be installed and signed in on the machine, and the user the server runs as has to be allowed to change `tailscale serve` (on Linux: `sudo tailscale set --operator=$USER`). The texts follow `LC_ALL`, `LC_MESSAGES` and `LANG`.

Profiles and agents are in `config.toml` in the state directory. A key is stored with `plyfold keys set <profile>/<VARIABLE>`, which reads it from the terminal without showing it, or from a pipe. A linked computer cannot change profiles or keys, so edit them on the server, and restart it after a change to `config.toml`.

A phone offers the folders that sessions have used before, and the ones you add on the server:

```sh
plyfold server repo add <folder>      # asks first if its Git settings run programs
plyfold server repo list
plyfold server repo remove <folder>   # takes back `add`; the folder itself stays
```

Only one Plyfold, app or server, can use a state directory at a time. The other `plyfold` commands (`start`, `resume` …) are for development and do not check this: do not use them on the state directory of a running server.

When the server stops it ends agents, terminals and commands, as the app does. `tailscale serve` keeps its entry, which leads nowhere until the next start.

## How it is protected

- It listens on 127.0.0.1 only. From outside it is reached through `tailscale serve`, by devices in your own tailnet, and never through `tailscale funnel`.
- Pairing with a code lets nobody in. Each device waits until you approve it on the server, in a terminal. Full access for a phone is asked about twice.
- The server makes its state directory for its owner only. If the folder was there already and others can open it, `run` and `status` say so.
- `status`, `pair` and the others reach the server through a Unix socket in the state directory (`control/server.sock`). The folder is open to its owner only (0700, the socket 0600), and both sides check the user at the other end. If the path is too long for a socket, it is in `$XDG_RUNTIME_DIR`.
- Keys are kept in the Secret Service if it works when the server starts. Otherwise they are in `keys/keys.json` in the state directory. **That file is not encrypted**: other users cannot read it, but root, backups and anything that runs as you can. The server refuses the file if it is a link, belongs to someone else, or others may read it. Once the file exists it stays in use; delete the keys in it to go back to the Secret Service.
- Agents run as the same user as the server. As with the app, one that may run any command could also read the key file or use the socket. Run the server as a user of its own if that matters to you.

## What reaches a phone, and what does not

Permission requests, questions, and the setup commands of a repository's `.plyfold.yaml` reach phones and linked computers. A phone allows setup commands for that one time only.

These need a linked computer, or the server's files:

- Trusting a repository, which `plyfold server repo add` also asks about. A phone is told that it cannot start there; the session does not wait.
- Commands too long to show in full on a phone. It can only refuse them.
- Unrestricted access for a workflow, side chats and reviewers.
- The task queue, which the app's window runs: a server does not start queued tasks.
