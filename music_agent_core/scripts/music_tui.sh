#!/usr/bin/env bash
# master_music workbench launcher (default engine: Lite).
set -euo pipefail
cd "$(dirname "$0")/.."

ui_mode="auto"
filtered=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --plain)
      ui_mode="plain"
      shift
      ;;
    --ui)
      ui_mode="${2:-auto}"
      shift 2
      ;;
    *)
      filtered+=("$1")
      shift
      ;;
  esac
done

if [[ "$ui_mode" == "auto" && -t 0 && -t 1 ]]; then
  if [[ -f build/pi-v1.7.0/packages/coding-agent/dist/index.js ]]; then
    ui_mode="pi"
  else
    printf '%s\n' '隔离 Pi 尚未构建，已切换到纯文本工作台。' >&2
  fi
fi

if [[ "$ui_mode" == "pi" ]]; then
  exec node --experimental-strip-types scripts/start_pi_music_tui.ts "${filtered[@]}"
else
  exec node --experimental-strip-types scripts/start_isolated_tui.ts "${filtered[@]}"
fi
