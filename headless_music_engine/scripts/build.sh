#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
build="$root/build"
src="$build/ardour-src-9.10"
prefix="$build/ardour-9.10"
mkdir -p "$build"
if [[ ! -d "$src" ]]; then cp -a --no-preserve=ownership "$root/reference/ardour" "$src"; fi
cd "$src"
env -u DISPLAY -u WAYLAND_DISPLAY ./waf configure \
  --with-backends=dummy,jack --no-lxvst --no-vst3 --no-lrdf --prefix="$prefix"
env -u DISPLAY -u WAYLAND_DISPLAY ./waf build -j"${WAF_JOBS:-$(nproc)}"
env -u DISPLAY -u WAYLAND_DISPLAY ./waf install
printf '%s\n' "Ardour installed at $prefix"
