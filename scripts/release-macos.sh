#!/bin/bash
# Publish a tagged version with the macOS build made on this Mac, for when GitHub has no macOS runner to give.
# The Windows and Linux builds still come from the tag's Release run. See docs/releasing.md.
#   scripts/release-macos.sh build 0.3.0          build the tag (no key needed)
#   scripts/release-macos.sh sign 0.3.0           fetch the other builds, sign the macOS update file, check everything
#   scripts/release-macos.sh publish 0.3.0        show what would be published
#   scripts/release-macos.sh publish 0.3.0 --yes  cancel the Release run and publish
# PLYFOLD_RELEASE_DIR  where to work (default: /tmp/plyfold-release-<version>)
# PLYFOLD_UPDATER_KEY  the updater's private key (default: ~/.tauri/plyfold-updater.key); its password, if any, goes in
#                      TAURI_SIGNING_PRIVATE_KEY_PASSWORD
# PLYFOLD_RELEASE_RUN  the id of the Release run, when it was started by hand
set -euo pipefail

usage() { sed -n '4,7s/^# *//p' "$0"; exit 2; }
fail() { echo "error: $*" >&2; exit 1; }

step=${1:-} VERSION=${2:-}
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || usage
TAG="v$VERSION"
export GH_REPO=Tettu0530/plyfold
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
CHECK="$REPO_ROOT/scripts/check-update-signature.mjs"
WORK=${PLYFOLD_RELEASE_DIR:-/tmp/plyfold-release-$VERSION}
SRC="$WORK/src" OUT="$WORK/out"
BUNDLE="$WORK/target/universal-apple-darwin/release/bundle"
CONF="$SRC/apps/desktop/src-tauri/tauri.conf.json"
MAC="Plyfold_${VERSION}_universal.app.tar.gz"
WIN="Plyfold_${VERSION}_x64-setup.exe"
LINUX_APPIMAGE="Plyfold_${VERSION}_amd64.AppImage"
LINUX_DEB="Plyfold_${VERSION}_amd64.deb"

release_run() {
  if [ -n "${PLYFOLD_RELEASE_RUN:-}" ]; then echo "$PLYFOLD_RELEASE_RUN"; return; fi
  gh run list --workflow release.yml --branch "$TAG" --limit 1 --json databaseId -q '.[0].databaseId // empty'
}

not_published() {
  # Only "not found" means it is free: any other failure (no network, not signed in) must stop here
  local answer
  if answer=$(gh release view "$TAG" --json tagName 2>&1); then fail "$TAG is already published"; fi
  [[ "$answer" == *"release not found"* ]] || fail "could not ask GitHub about $TAG: $answer"
}

build() {
  [ "$(uname)" = Darwin ] || fail "this needs a Mac"
  [ -z "$(gh variable list --json name -q '.[]|select(.name=="MACOS_SIGNING_TEAM_ID").name')" ] ||
    fail "releases are signed with a Developer ID (MACOS_SIGNING_TEAM_ID), which this script does not do"
  [ ! -e "$SRC" ] || fail "$SRC exists: remove it with 'git worktree remove', or set PLYFOLD_RELEASE_DIR"
  mkdir -p "$WORK"
  WORK=$(cd "$WORK" && pwd -P) SRC="$WORK/src"
  git -C "$REPO_ROOT" fetch -q origin "refs/tags/$TAG:refs/tags/$TAG"
  git -C "$REPO_ROOT" worktree add -q --detach "$SRC" "refs/tags/$TAG"
  [ "$(jq -r .version "$CONF")" = "$VERSION" ] || fail "$TAG holds another version of the app"

  # Nothing from this shell may sign the build, and no path of this Mac may end up in it
  local name
  for name in $(env | cut -d= -f1 | grep -E '^(APPLE|TAURI_SIGNING)_' || true); do unset "$name"; done
  export CARGO_TARGET_DIR="$WORK/target"
  export RUSTFLAGS="--remap-path-prefix=$HOME/.cargo=/cargo --remap-path-prefix=$HOME/.rustup=/rustup --remap-path-prefix=$SRC=/plyfold"
  export CFLAGS="-ffile-prefix-map=$HOME/.cargo=/cargo" CXXFLAGS="-ffile-prefix-map=$HOME/.cargo=/cargo"
  rustup target add aarch64-apple-darwin x86_64-apple-darwin
  cd "$SRC/apps/desktop"
  npm ci --no-audit --no-fund
  nice -n 10 npm run tauri build -- --target universal-apple-darwin
  check_app "$BUNDLE/macos/Plyfold.app"
  echo "built: $BUNDLE"
}

check_app() {
  local app=$1 archs
  codesign --verify --deep --strict "$app" || fail "the app's code signature is not valid"
  archs=$(lipo -archs "$app/Contents/MacOS/$(defaults read "$app/Contents/Info" CFBundleExecutable)")
  [[ "$archs" == *arm64* && "$archs" == *x86_64* ]] || fail "the app is not universal ($archs)"
  if grep -rqF "$HOME/" "$app"; then fail "the app holds paths of this Mac: $(grep -rlF "$HOME/" "$app" | head -3)"; fi
}

sign() {
  local app="$BUNDLE/macos/Plyfold.app" key=${PLYFOLD_UPDATER_KEY:-$HOME/.tauri/plyfold-updater.key} run
  [ -d "$app" ] || fail "nothing built yet: run 'build' first"
  [ -f "$key" ] || fail "no key at $key"
  check_app "$app"
  run=$(release_run)
  [ -n "$run" ] || fail "no Release run for $TAG: set PLYFOLD_RELEASE_RUN"
  rm -rf "$WORK/dist" "$OUT"
  mkdir "$WORK/dist" "$OUT"
  gh run download "$run" -n plyfold-Windows -n plyfold-Linux -n plyfold-server-x64 -n plyfold-server-arm64 -D "$WORK/dist"
  find "$WORK/dist" -type f -exec cp {} "$OUT/" \;
  cp "$BUNDLE/dmg/Plyfold_${VERSION}_universal.dmg" "$OUT/"
  COPYFILE_DISABLE=1 tar czf "$OUT/$MAC" --no-xattrs --uid 0 --gid 0 --uname "" --gname "" -C "$BUNDLE/macos" Plyfold.app

  # The password goes by the environment, out of the process list. The version has to be given: installed copies check it
  (cd "$SRC/apps/desktop" &&
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" \
      npx tauri signer sign -f "$key" --app-version "$VERSION" "$OUT/$MAC" </dev/null >/dev/null)
  check_files
  echo "ready in $OUT; next: scripts/release-macos.sh publish $VERSION"
}

# The twelve files of a release, each update file signed for this version, and the packed app the same as the built one
check_files() {
  local want have
  want=$(printf '%s\n' "$MAC" "$MAC.sig" "$WIN" "$WIN.sig" "$LINUX_APPIMAGE" "$LINUX_APPIMAGE.sig" \
    "$LINUX_DEB" "$LINUX_DEB.sig" "Plyfold_${VERSION}_universal.dmg" \
    "Plyfold_${VERSION}_x64_en-US.msi" \
    "plyfold-server_${VERSION}_linux_x64.tar.gz" "plyfold-server_${VERSION}_linux_arm64.tar.gz" | sort)
  have=$(find "$OUT" -type f ! -name SHA256SUMS.txt -exec basename {} \; | sort)
  [ "$want" = "$have" ] || fail "unexpected files in $OUT:
$(diff <(echo "$want") <(echo "$have") || true)"
  node "$CHECK" "$CONF" "$VERSION" "$OUT/$MAC" "$OUT/$WIN" "$OUT/$LINUX_APPIMAGE" "$OUT/$LINUX_DEB" || fail "a signature is wrong"
  rm -rf "$WORK/unpacked"
  mkdir "$WORK/unpacked"
  tar xzf "$OUT/$MAC" -C "$WORK/unpacked"
  codesign --verify --deep --strict "$WORK/unpacked/Plyfold.app" || fail "the packed app's code signature is not valid"
  diff -r "$WORK/unpacked/Plyfold.app" "$BUNDLE/macos/Plyfold.app" || fail "the packed app differs from the built one"
}

# From here on, the same as the Publish job in .github/workflows/release.yml
feed_entry() {
  jq -n --arg url "https://github.com/$GH_REPO/releases/download/$TAG/$1" --rawfile sig "$OUT/$1.sig" '{url: $url, signature: $sig}'
}

publish() {
  [ -d "$OUT" ] || fail "nothing signed yet: run 'sign' first"
  check_files
  not_published
  (cd "$OUT" && rm -f SHA256SUMS.txt && shasum -a 256 -- * > ../SHA256SUMS.txt && mv ../SHA256SUMS.txt . && cat SHA256SUMS.txt)
  awk -v v="$VERSION" 'index($0, "## [" v "]") == 1 { on = 1; next } on && /^## \[/ { exit } on { print }' "$SRC/CHANGELOG.md" > "$WORK/notes.md"
  [ -s "$WORK/notes.md" ] || fail "CHANGELOG.md has no section for $VERSION"
  cat "$SRC/.github/release-install.md" >> "$WORK/notes.md"
  jq -n --arg version "$VERSION" --arg notes "https://github.com/$GH_REPO/releases/tag/$TAG" --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --argjson mac "$(feed_entry "$MAC")" --argjson win "$(feed_entry "$WIN")" \
    --argjson linux_appimage "$(feed_entry "$LINUX_APPIMAGE")" --argjson linux_deb "$(feed_entry "$LINUX_DEB")" \
    '{version: $version, notes: $notes, pub_date: $date, platforms: {"darwin-aarch64": $mac, "darwin-x86_64": $mac, "windows-x86_64": $win, "linux-x86_64": $linux_appimage, "linux-x86_64-appimage": $linux_appimage, "linux-x86_64-deb": $linux_deb}}' \
    > "$WORK/latest.json"

  local run
  run=$(release_run)
  if [ "${1:-}" != --yes ]; then
    echo "nothing was published. With --yes: cancel run ${run:-(none)} if it still goes, publish these files as $TAG, and point the update feed at $VERSION"
    return
  fi

  # Two publishers must not meet: stop GitHub's run first, then look again
  if [ -n "$run" ] && [ "$(gh run view "$run" --json status -q .status)" != completed ]; then
    gh run cancel "$run"
    for _ in $(seq 1 60); do
      [ "$(gh run view "$run" --json status -q .status)" = completed ] && break
      sleep 5
    done
    [ "$(gh run view "$run" --json status -q .status)" = completed ] || fail "run $run did not stop"
  fi
  not_published

  local pre=--prerelease=false
  if [[ "$VERSION" == 0.* || "$VERSION" == *-* ]]; then pre=--prerelease; fi
  gh release create "$TAG" "$OUT"/* --verify-tag --title "Plyfold $VERSION" --notes-file "$WORK/notes.md" "$pre"

  # What GitHub holds has to be what was checked here, before installed copies hear of it
  local name sum
  while read -r sum name; do
    [ "$(gh release view "$TAG" --json assets -q ".assets[]|select(.name==\"$name\").digest")" = "sha256:$sum" ] ||
      fail "$name on GitHub differs from the local file: the update feed was left as it was"
  done < "$OUT/SHA256SUMS.txt"
  gh release upload updater "$WORK/latest.json" --clobber
  echo "published $TAG"
}

case "$step" in
  build) build ;;
  sign) sign ;;
  publish) publish "${3:-}" ;;
  *) usage ;;
esac
