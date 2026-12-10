#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$ROOT/scripts/check_env.sh"
BUILD="$ROOT/build/pi-v1.7.0"
# A distributed prebuild can exist without the optional, read-only source checkout.
packages=(telemetry schema chord tui codemode mcp ai durable env agent coding-agent)
for input in package.json package-lock.json tsconfig.json tsconfig.base.json scripts "${packages[@]/#/packages/}"; do
  if [[ ! -e "$ROOT/reference/pi/$input" ]]; then
    echo "Missing Pi v1.7.0 source: reference/pi/$input. Existing runtime left untouched." >&2
    exit 1
  fi
done
if [[ -e "$BUILD" ]]; then chmod -R u+w "$BUILD" || true; fi
rm -rf "$BUILD"
mkdir -p "$BUILD/packages"
# Copy only the coding-agent dependency closure needed for the controlled build.
cp --no-preserve=mode,ownership "$ROOT/reference/pi/package.json" "$ROOT/reference/pi/package-lock.json" "$ROOT/reference/pi/tsconfig.json" "$ROOT/reference/pi/tsconfig.base.json" "$BUILD/"
cp -R --no-preserve=mode,ownership "$ROOT/reference/pi/scripts" "$BUILD/scripts"
for package in "${packages[@]}"; do
  cp -R --no-preserve=mode,ownership "$ROOT/reference/pi/packages/$package" "$BUILD/packages/$package"
done
# Build output and dependencies stay under git-ignored build/; reference/pi remains untouched.
(cd "$BUILD" && npm ci --ignore-scripts --no-audit --no-fund)
(cd "$BUILD" && for package in telemetry schema chord tui codemode mcp; do npm --prefix "packages/$package" run build; done)
# The v1.7.0 source snapshot intentionally omits generated provider catalog JSON.
# Compile the offline-safe AI package directly, then build the remaining dependency closure.
(cd "$BUILD" && mkdir -p packages/ai/src/providers/data && printf '{}\n' > packages/ai/src/providers/data/.manifest.json && for source in packages/ai/src/providers/*.models.ts; do provider="$(basename "$source" .models.ts)"; printf '{}\n' > "packages/ai/src/providers/data/$provider.json"; done)
# A01's empty generated catalog is replaced with an explicit, offline deterministic catalog.
(cd "$BUILD" && cat > packages/ai/src/providers/data/offline-deterministic.json <<'JSON'
[{"id":"replay-v1","name":"Offline Replay v1","reasoning":false,"contextWindow":32768,"maxTokens":4096,"input":["text"]},{"id":"replay-v2","name":"Offline Replay v2","reasoning":true,"contextWindow":65536,"maxTokens":8192,"input":["text"]}]
JSON
)
(cd "$BUILD" && ./node_modules/.bin/tsc -p packages/ai/tsconfig.build.json --noCheck)
(cd "$BUILD" && for package in durable env agent coding-agent; do npm --prefix "packages/$package" run build; done)
printf '%s\n' "ISOLATED_PI_BUILD=PASS" "OFFLINE_PROVIDER_CATALOG=2" "UPSTREAM_SHA=fb0fe823539f6d04850f6e34748c01f01f212e1f" "COPIED_PACKAGES=telemetry,schema,chord,tui,codemode,mcp,ai,durable,env,agent,coding-agent"
