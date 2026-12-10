#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
status=0

check() {
  local label="$1"
  shift
  if "$@"; then
    printf 'OK       %s\n' "$label"
  else
    printf 'MISSING  %s\n' "$label"
    status=1
  fi
}

has_command() {
  command -v "$1" >/dev/null 2>&1
}

has_audio_player() {
  local player
  for player in pw-play paplay ffplay aplay; do
    if has_command "$player"; then
      return 0
    fi
  done
  return 1
}

check 'Rust (rustc)' has_command rustc
check 'Cargo' has_command cargo
check 'Node.js' has_command node
check 'npm' has_command npm
check 'ffmpeg' has_command ffmpeg
check 'Audio player (pw-play/paplay/ffplay/aplay)' has_audio_player
check 'music_engine/target/release/music-engine' test -x "$root/music_engine/target/release/music-engine"
check 'music_agent_core/build/pi-v1.7.0' test -f "$root/music_agent_core/build/pi-v1.7.0/packages/coding-agent/dist/index.js"
if [[ -d "$root/music_agent_core/build/hq_sound_packs" ]]; then
  printf 'OK       HQ Sound Pack directory\n'
else
  printf 'ABSENT   HQ Sound Pack directory (created at workbench startup)\n'
fi
if [[ -d "$root/.amt_runtime" ]]; then
  printf 'OK       .amt_runtime (optional)\n'
else
  printf 'ABSENT   .amt_runtime (optional)\n'
fi
exit "$status"
