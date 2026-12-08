#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
printf 'workspace=%s\n' "$root"
printf 'os='; . /etc/os-release; printf '%s %s\n' "${NAME:-unknown}" "${VERSION_ID:-unknown}"
printf 'gcc='; gcc --version | head -1
printf 'python='; python3 --version
printf 'waf='; "$root/reference/ardour/waf" --version
printf 'display=%s wayland=%s\n' "${DISPLAY-}" "${WAYLAND_DISPLAY-}"
printf 'LV2_PATH=%s\n' "${LV2_PATH-<unset>}"
printf 'VAMP_PATH=%s\n' "${VAMP_PATH-<unset>}"
lv2_ok=false; IFS=: read -ra lv2_roots <<< "${LV2_PATH-}"; for d in "${lv2_roots[@]}" /usr/lib64/lv2; do [[ -d "$d" ]] && lv2_ok=true; done
if $lv2_ok; then printf 'lv2_search=available\n'; else printf 'lv2_search=missing\n'; fi
if [[ -n "${VAMP_PATH-}" && -d "${VAMP_PATH}" ]]; then printf 'vamp_search=available\n'; else printf 'vamp_search=missing\n'; fi
for p in boost glib-2.0 glibmm-2.4 sndfile libcurl libarchive liblo taglib vamp-sdk vamp-hostsdk rubberband aubio samplerate lv2 serd-0 sord-0 sratom-0 lilv-0 suil-0 fftw3f flac ogg alsa jack; do
  if pkg-config --exists "$p"; then printf 'pkg %-18s %s\n' "$p" "$(pkg-config --modversion "$p")"; else printf 'pkg %-18s MISSING\n' "$p"; fi
done
if rpm -q fluid-soundfont-gm >/dev/null 2>&1; then rpm -q fluid-soundfont-gm; else echo 'fluid-soundfont-gm=MISSING'; fi
printf 'reference_git='; git -C "$root/reference/ardour" status --porcelain
