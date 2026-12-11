#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export HME_BINARY="$(realpath -m "${HME_BINARY:-$root/music_engine/target/release/music-engine}")"
export HME_ENGINE_KIND=lite
export MUSIC_SKIP_PI_BUILD=1
export CARGO_NET_OFFLINE=true
export npm_config_offline=true

# The desktop or another project can already own a healthy engine. Only new
# processes can be left behind by this run, including its integration tests.
MUSIC_PREEXISTING_PIDS="$(cd "$root/music_agent_core" && node --experimental-strip-types --input-type=module -e 'import { residualMusicProcessIds } from "./scripts/music-engine-env.ts"; console.log(JSON.stringify(residualMusicProcessIds()))')"
export MUSIC_PREEXISTING_PIDS

(cd "$root/music_engine" && cargo test --locked)
(cd "$root/music_integration" && npm run typecheck && npm test)
(cd "$root/music_agent_core" && bash scripts/run_all_tests.sh)
