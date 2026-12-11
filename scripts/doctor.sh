#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/environment.sh
status=0
strict_tui=0

case "${1:-}" in
  '') ;;
  --tui) strict_tui=1 ;;
  --help) printf '用法：scripts/doctor.sh [--tui]\n'; exit 0 ;;
  *) printf '未知参数：%s\n' "$1" >&2; exit 2 ;;
esac
if (( $# > 1 )); then
  printf '用法：scripts/doctor.sh [--tui]\n' >&2
  exit 2
fi

check() {
  local required="$1" label="$2" hint="$3"
  shift 3
  if "$@"; then
    printf 'OK       %s\n' "$label"
  elif (( required )); then
    printf 'MISSING  %s。%s\n' "$label" "$hint"
    status=1
  else
    printf 'OPTIONAL %s。%s\n' "$label" "$hint"
  fi
}

has_decoder() {
  find_decoder "$1" >/dev/null
}

has_audio_player() {
  local player
  for player in pw-play paplay ffplay aplay; do
    if command -v "$player" >/dev/null; then
      return 0
    fi
  done
  return 1
}

has_command() {
  command -v "$1" >/dev/null
}

check 1 'Rust (rustc)' '通过 rustup 安装 Rust stable。' has_command rustc
check 1 'Cargo' '通过 rustup 安装 Rust stable。' has_command cargo
node_version="$(node --version 2>/dev/null || true)"
check 1 "Node.js（${node_version:-未检测到}）" '安装 Node.js 24 或更新版本。' node_supported "$node_version"
check 1 'npm' '安装包含 npm 的 Node.js。' has_command npm

if node_supported "$node_version"; then
  if font="$(node scripts/soundfont.mjs)"; then
    printf 'OK       SoundFont（%s）\n' "$font"
  else
    status=1
  fi
else
  printf 'SKIPPED  SoundFont。安装支持的 Node.js 后重新检查。\n'
fi
for decoder in ffmpeg ffprobe; do
  check 1 "$decoder" '安装 ffmpeg 软件包。' has_decoder "$decoder"
done
for module in music_integration music_agent_core music_desktop; do
  check 1 "$module/node_modules" '运行 make setup。' test -d "$module/node_modules"
done
engine=music_engine/target/release/music-engine
if [[ ! -x "$engine" && -x "$engine.exe" ]]; then engine+=.exe; fi
check 1 "$engine" '运行 make setup。' test -x "$engine"

printf '\n终端工作台扩展\n'
check "$strict_tui" '隔离 Pi' '已有 Pi 源码快照时，在 music_agent_core 运行 bash scripts/build.sh。' \
  test -f music_agent_core/build/pi-v1.7.0/packages/coding-agent/dist/index.js
check "$strict_tui" '终端音频播放器' '安装 pw-play、paplay、ffplay 或 aplay。' has_audio_player
check "$strict_tui" '.amt_runtime' '需要旋律转录扩展时，按日常使用手册准备本地 AMT 环境。' test -d .amt_runtime
check "$strict_tui" 'hq_sound_packs' '运行 make tui 启动工作台以准备音色库目录。' \
  test -d music_agent_core/build/hq_sound_packs
exit "$status"
