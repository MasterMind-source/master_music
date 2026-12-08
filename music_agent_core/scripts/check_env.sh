#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ISOLATION_ROOT="${ROOT}/build/isolation"
mkdir -p "$ISOLATION_ROOT" "$ISOLATION_ROOT/home" "$ISOLATION_ROOT/xdg-config" "$ISOLATION_ROOT/xdg-data" "$ISOLATION_ROOT/xdg-state" "$ISOLATION_ROOT/xdg-cache" "$ISOLATION_ROOT/pi-agent" "$ISOLATION_ROOT/pi-sessions"
export HOME="$ISOLATION_ROOT/home"
export XDG_CONFIG_HOME="$ISOLATION_ROOT/xdg-config"
export XDG_DATA_HOME="$ISOLATION_ROOT/xdg-data"
export XDG_STATE_HOME="$ISOLATION_ROOT/xdg-state"
export XDG_CACHE_HOME="$ISOLATION_ROOT/xdg-cache"
export PI_CODING_AGENT_DIR="$ISOLATION_ROOT/pi-agent"
export PI_CODING_AGENT_SESSION_DIR="$ISOLATION_ROOT/pi-sessions"
export PATH="/usr/bin:/bin"
IFS=: read -r -a path_entries <<< "$PATH"
for path_entry in "${path_entries[@]}"; do
  case "$path_entry" in
    */.local/bin|*/.local/bin/*|*/.pi|*/.pi/*)
      echo "host Pi path leaked into PATH" >&2
      exit 1
      ;;
  esac
done
node --experimental-strip-types -e 'import("./packages/runtime-core/src/security.ts").then(({assertIsolatedEnvironment}) => assertIsolatedEnvironment(process.argv[1], process.env))' "$ISOLATION_ROOT"
printf '%s\n' "ISOLATION_ROOT=$ISOLATION_ROOT" "HOST_PI_SNAPSHOT_DIFF=0"
