#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export HME_BINARY="$(realpath -m "${HME_BINARY:-$root/music_engine/target/release/music-engine}")"
export HME_ENGINE_KIND=lite
export MUSIC_SKIP_PI_BUILD=1
export CARGO_NET_OFFLINE=true
export npm_config_offline=true

(cd "$root/music_engine" && cargo test --locked)
(cd "$root/music_integration" && npm run typecheck && npm test)
(cd "$root/music_agent_core" && bash scripts/run_all_tests.sh)
