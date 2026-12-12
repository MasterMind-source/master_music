#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null; then
  printf '%s\n' '请先安装 Node.js 24+（含 npm）。' >&2
  exit 1
fi
exec node "$(dirname "${BASH_SOURCE[0]}")/doctor.mjs" "$@"
