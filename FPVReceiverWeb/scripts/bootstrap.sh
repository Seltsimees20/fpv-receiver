#!/usr/bin/env bash
# Fetch fpvDROID (and with it wifi-sdr, devourer and libusb) at the commits this site was written against, into
# deps/fpvDROID, and apply the macOS patch (patches/). Run once; again after changing FPVDROID_COMMIT.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
FPVDROID_URL=${FPVDROID_URL:-https://github.com/Auburn/fpvDROID.git}
FPVDROID_COMMIT=${FPVDROID_COMMIT:-296ef7150a9576fd0fb9c81cc7d67480c40b1562}  # main, 2026-12-18
DEST="$ROOT/deps/fpvDROID"

mkdir -p "$ROOT/deps"
if [ ! -d "$DEST/.git" ]; then
  git clone --filter=blob:none "$FPVDROID_URL" "$DEST"
fi
cd "$DEST"
if [ "$(git rev-parse HEAD)" != "$FPVDROID_COMMIT" ]; then
  git fetch --quiet origin
  git -c advice.detachedHead=false checkout --quiet "$FPVDROID_COMMIT"
fi
# the submodules at the commits fpvDROID pins: wifi-sdr and libusb, and under wifi-sdr devourer. Not devourer's own
# reference/ submodules (vendor driver trees, ~0.5 GB) nor wifi-sdr's libusb copy (its web build's): the build needs
# neither.
git submodule sync --quiet
git submodule update --init --quiet third_party/wifi-sdr third_party/libusb
git -C third_party/wifi-sdr submodule sync --quiet
git -C third_party/wifi-sdr submodule update --init --quiet external/devourer

# the macOS patches: idempotent (each left alone when already in). fpvdroid-*: fpvDROID's tree; wifi-sdr-*: its
# wifi-sdr submodule (fpvDROID applies its own wifi-sdr patch at configure time, to other files).
apply_in() {  # DIR PATCH
  if git -C "$1" apply --reverse --check "$2" 2>/dev/null; then
    echo "already applied: $(basename "$2")"
    return
  fi
  if ! git -C "$1" apply --check "$2" 2>/dev/null; then
    # an older version of this patch is in: put its files back as they were, then apply this one
    git -C "$1" apply --numstat "$2" | awk '{print $3}' | while read -r f; do git -C "$1" checkout -- "$f"; done
    echo "updating: $(basename "$2")"
  fi
  git -C "$1" apply "$2"
  echo "applied: $(basename "$2")"
}
for p in "$ROOT"/patches/fpvdroid-*.patch; do apply_in "$DEST" "$p"; done
for p in "$ROOT"/patches/wifi-sdr-*.patch; do apply_in "$DEST/third_party/wifi-sdr" "$p"; done
echo "fpvDROID ready at $DEST ($(git rev-parse --short HEAD))"
