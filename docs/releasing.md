# Releasing

Pushing a version tag builds the installers on GitHub Actions and publishes them as a release (`.github/workflows/release.yml`):

| System | Files |
|---|---|
| macOS (one universal build for Apple silicon and Intel) | `.dmg` |
| Windows 10/11 (x64) | `-setup.exe` (NSIS) and `.msi` |
| Linux (x64, built on Ubuntu 22.04) | `.AppImage` and `.deb` |
| Plyfold Server for Linux (x64 and ARM64, built on Ubuntu 22.04) | `plyfold-server_<version>_linux_<arch>.tar.gz` |

Every release also gets `SHA256SUMS.txt`, which `install.sh` and `install.ps1` (at the repository root, fetched from `main`) check before installing. The notes are that version's section of `CHANGELOG.md`, followed by the install steps in `.github/release-install.md`. Versions below 1.0 are marked as pre-releases.

## Updates from inside the app

Installed copies check `https://github.com/Tettu0530/plyfold/releases/download/updater/latest.json` a little after they start and every six hours (Settings → Info checks on demand). The Release workflow signs the update files (`.app.tar.gz` for macOS, the NSIS `-setup.exe` for Windows, the AppImage for Linux) and replaces `latest.json` in the release tagged `updater` once a version is published. The app installs an update only when its signature matches the public key in `tauri.conf.json`. After a verified download, Plyfold asks whether to restart and apply the update. If you choose Later, reopen the prompt from the sidebar or Settings → Info while the app is running.

The signing key is kept out of the repository:

- `TAURI_SIGNING_PRIVATE_KEY` (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, empty if the key has none) are repository secrets. Without them the installers are still built, but no update files, and the feed stays as it was
- Keep a copy of the private key somewhere safe. If it is lost, installed copies can no longer update themselves: a new key means a new public key, which only a manually installed version carries

The `.deb` and Plyfold Server are not updated from inside the app; `install.sh` updates them.

## Steps

1. On a branch from `main`, set the new version everywhere and move the Unreleased notes under it:

   ```sh
   node scripts/bump-version.mjs 0.3.0
   ```

   This updates `tauri.conf.json`, `package.json`, `package-lock.json`, every `Cargo.toml`, `Cargo.lock` and `CHANGELOG.md`. Add a one-line summary under the new heading if you like.

2. Open a pull request, let CI pass, and merge it.

3. Tag the merge commit on `main` and push the tag:

   ```sh
   git switch main && git pull
   git tag v0.3.0
   git push origin v0.3.0
   ```

4. The Release workflow checks that the tag matches the app version and that the changelog has a section for it, builds the three systems in parallel (about 20 minutes), and publishes the release. Edit the notes on GitHub afterwards if you want highlights at the top.

To build a tag again (for example after a runner failure), run the workflow by hand from the Actions tab with the tag. It replaces the files and keeps the notes.

### When no macOS runner comes

GitHub sometimes has no macOS machine to give, and the macOS job is cancelled after waiting. Run it again first. If that keeps failing, the macOS build can be made on a Mac and published with the Windows and Linux builds of the same run:

```sh
scripts/release-macos.sh build 0.3.0          # builds the tag in a folder of its own; needs no key
scripts/release-macos.sh sign 0.3.0           # fetches the other builds (Windows, Linux, Server), signs the update file, checks everything
scripts/release-macos.sh publish 0.3.0        # shows what would be published
scripts/release-macos.sh publish 0.3.0 --yes  # cancels the Release run and publishes
```

It needs `gh` (signed in with write access), `jq`, Node, Rust, and the updater's private key at `~/.tauri/plyfold-updater.key` (or `PLYFOLD_UPDATER_KEY`). The key is used by `sign` only. The script refuses a version that is already published, a build that holds paths of the Mac it was made on, and an update file whose signature does not match the public key in `tauri.conf.json` or names another version. Open the built app once before publishing: the script does not start it.

It builds with ad hoc signing only, and stops when `MACOS_SIGNING_TEAM_ID` is set. Afterwards remove the source folder with `git worktree remove /tmp/plyfold-release-0.3.0/src`, then the rest of `/tmp/plyfold-release-0.3.0`.

A pull request that changes the workflow builds all three systems without publishing, so changes to it can be tried first.

## macOS distribution signing

To sign and notarize macOS releases, set the GitHub Actions repository variable `MACOS_SIGNING_TEAM_ID` to the Apple Developer Team ID and add these Actions secrets:

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE` | Base64-encoded password-protected Developer ID Application `.p12`, including the private key |
| `APPLE_CERTIFICATE_PASSWORD` | Password set when exporting the `.p12` |
| `APPLE_API_ISSUER` | Issuer ID for the App Store Connect team API key |
| `APPLE_API_KEY` | Key ID for the App Store Connect team API key |
| `APPLE_API_PRIVATE_KEY` | Text of the corresponding `.p8` private key, including its header and footer |

The release runner checks the app bundle's Developer ID signature, team, bundle ID and stapled notarization ticket before uploading it. Keep the same Team ID and `dev.plyfold.app` bundle ID across releases so macOS can match privacy grants to the updated app. The first switch from an ad hoc build may prompt again for permissions. macOS can still prompt the first time the app accesses a different protected location.

With no team configured, macOS releases use ad hoc signing. The workflow also builds pull requests with ad hoc signing and passes Apple credentials only to the signed release step. Windows installers currently ship without Authenticode signatures.

[Apple's code-signing requirements](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements) and [Tauri's signing and notarization guide](https://v2.tauri.app/distribute/sign/macos/) describe how to obtain the certificate and API credentials.
