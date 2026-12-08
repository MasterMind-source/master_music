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

if [[ "$ui_mode" == "pi" ]] || [[ "$ui_mode" == "auto" && -t 0 && -t 1 ]]; then
  exec node --experimental-strip-types scripts/start_pi_music_tui.ts "${filtered[@]}"
else
  exec node --experimental-strip-types scripts/start_isolated_tui.ts "${filtered[@]}"
fi
