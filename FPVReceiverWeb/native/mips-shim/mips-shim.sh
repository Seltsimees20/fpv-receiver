#!/bin/sh
# Stands in for mipsel-linux-gnu-as / -ld / -objcopy (GNU binutils for MIPS, which macOS does not have) when wifi-sdr
# builds its on-chip programs: as and ld only leave an empty file where their output would be, and objcopy copies
# in the program assembled beforehand (core/fw-prebuilt/NAME.bin, made from wifi-sdr's src/fw/NAME.S by the real
# binutils: scripts/rebuild-firmware.sh). Called as  mips-shim.sh as|ld|objcopy ARGS...
set -e
tool="$1"; shift
here="$(cd "$(dirname "$0")" && pwd)"
prebuilt="${FPV_PREBUILT_FW:-$here/../fw-prebuilt}"
last=""
for a in "$@"; do last="$a"; done
case "$tool" in
  as|ld)
    # ... -o OUT ...
    out=""
    prev=""
    for a in "$@"; do
      if [ "$prev" = "-o" ]; then out="$a"; fi
      prev="$a"
    done
    [ -n "$out" ] || { echo "mips-shim: no -o in: $*" >&2; exit 1; }
    : > "$out"
    ;;
  objcopy)
    # -O binary -j .text IN.elf OUT.bin
    name="$(basename "$last")"
    src="$prebuilt/$name"
    [ -f "$src" ] || { echo "mips-shim: no prebuilt $name in $prebuilt (scripts/rebuild-firmware.sh)" >&2; exit 1; }
    cp "$src" "$last"
    ;;
  *)
    echo "mips-shim: unknown tool $tool" >&2; exit 1 ;;
esac
