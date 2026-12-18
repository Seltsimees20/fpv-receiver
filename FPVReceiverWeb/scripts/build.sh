#!/usr/bin/env bash
# Build the site into dist/: libusb (Emscripten/WebUSB backend) -> fpvreceiver.{js,wasm} -> site/ + those.
# Needs Emscripten (emcc, emcmake: 4.0 or newer for JSPI), CMake, Ninja, git, pkg-config.
#   macOS: brew install emscripten cmake ninja pkg-config      Linux / CI: emsdk (see .github/workflows/deploy.yml)
# Serve it locally with: node scripts/serve.mjs   (http://localhost:8080)
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
for t in emcmake emcc cmake ninja git pkg-config; do
  command -v "$t" >/dev/null || { echo "missing: $t" >&2; exit 1; }
done
bash scripts/bootstrap.sh
FD="$ROOT/deps/fpvDROID"
OUT="$ROOT/build"
export EM_CACHE=${EM_CACHE:-$OUT/emcache}

# 1. libusb with its WebUSB backend (fpvDROID's web/libusb)
emcmake cmake -S "$FD/web/libusb" -B "$OUT/libusb" -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DLIBUSB_SRC="$FD/third_party/libusb" -DWSDR_EXC_FLAGS="-fwasm-exceptions;-pthread" \
  -DCMAKE_INSTALL_PREFIX="$OUT/prefix" >/dev/null
cmake --build "$OUT/libusb"
cmake --install "$OUT/libusb" >/dev/null

# 2. the receiver (devourer finds libusb with pkg-config; emcmake passes EM_PKG_CONFIG_PATH on)
EM_PKG_CONFIG_PATH=$OUT/prefix/lib/pkgconfig PKG_CONFIG_PATH=$OUT/prefix/lib/pkgconfig \
  emcmake cmake -S "$ROOT/native" -B "$OUT/wasm" -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DFPVDROID_DIR="$FD" -DLIBUSB_PREFIX="$OUT/prefix" >/dev/null
cmake --build "$OUT/wasm" --target fpvreceiver

# 3. the site
rm -rf "$ROOT/dist"
cp -r "$ROOT/site" "$ROOT/dist"
cp "$OUT/wasm/fpvreceiver.js" "$OUT/wasm/fpvreceiver.wasm" "$ROOT/dist/"
cp "$FD/third_party/wifi-sdr/web/site/wsdr_bulkin.js" "$ROOT/dist/"  # the stream's bulk-IN reader (worker.js)
# the build's commit, and where its source is (shown under Settings: the GPL asks for the source to be at hand)
SRC=${SOURCE_URL:-}
[ -z "$SRC" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && SRC="${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY"
[ -z "$SRC" ] && SRC=$(git -C "$ROOT" remote get-url origin 2>/dev/null | sed -E 's#^git@github.com:#https://github.com/#; s#\.git$##' || true)
cat >"$ROOT/dist/build.js" <<JS
export const BUILD = '$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo dev)';
export const SOURCE = '${SRC:-https://github.com/Auburn/fpvDROID}';
JS
ls -la "$ROOT/dist"
