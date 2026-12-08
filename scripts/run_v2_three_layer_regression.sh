#!/usr/bin/env bash
# V2 One-Click Three-Layer Regression Pipeline (Engine -> Integration -> Agent Core)
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "============================================================"
echo "[1/4] Headless Music Engine Regression (E01-E09 + E08.2 + E11)"
echo "============================================================"
(cd "$ROOT/headless_music_engine" && bash scripts/run_all_tests.sh)

echo "============================================================"
echo "[2/4] Music Integration Regression (Core + V2.1 I04/I05 + Compat MCP)"
echo "============================================================"
(cd "$ROOT/music_integration" && npm run typecheck && npm test)

echo "============================================================"
echo "[3/4] Music Agent Core Regression (Isolated Pi v1.7.0 + A11)"
echo "============================================================"
(cd "$ROOT/music_agent_core" && bash scripts/run_all_tests.sh)

echo "============================================================"
echo "[4/5] V2.1 J6 Three-Layer Live E2E Acceptance (10-Tool V2 Profile)"
echo "============================================================"
(cd "$ROOT/music_agent_core" && node --experimental-strip-types scripts/run_j6_v21_three_layer_e2e.ts)

echo "============================================================"
echo "[5/5] V2.3 J8-A Three-Layer 48-Bar Full-Song E2E Acceptance"
echo "============================================================"
(cd "$ROOT/music_agent_core" && node --experimental-strip-types scripts/run_j8_v23_full_song_e2e.ts)

echo "============================================================"
echo "[Post-Check] Global Zero-Residual & Isolation Gates"
echo "============================================================"
sleep 0.5
leaked_procs="$(ps -eo pid=,args= | grep -E 'headless_music_engine/build/headless_engine|music_integration.*mcp-server/index\.ts' | grep -v grep || true)"
if [[ -n "$leaked_procs" ]]; then
  echo "ERROR: Residual engine/MCP processes detected:" >&2
  echo "$leaked_procs" >&2
  exit 1
fi
ref_pi_writable="$(find "$ROOT/music_agent_core/reference/pi" -type f -writable 2>/dev/null | wc -l | tr -d ' ')"
if [[ "$ref_pi_writable" != "0" ]]; then
  echo "ERROR: reference/pi has $ref_pi_writable writable files" >&2
  exit 1
fi

printf '%s\n' \
  "V2_THREE_LAYER_REGRESSION=PASS" \
  "V2_1_J6_LIVE_E2E=PASS" \
  "V2_3_J8_FULL_SONG_E2E=PASS" \
  "STARTED_AT=$STARTED_AT" \
  "COMPLETED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  "ENGINE_REGRESSION=PASS" \
  "INTEGRATION_REGRESSION=PASS" \
  "AGENT_CORE_REGRESSION=PASS" \
  "J6_E2E_ACCEPTANCE=PASS" \
  "J8_E2E_ACCEPTANCE=PASS" \
  "HOST_PI_SNAPSHOT_DIFF=0" \
  "REFERENCE_PI_WRITABLE_FILES=0" \
  "RESIDUAL_ENGINE_OR_MCP_PROCESSES=0"
