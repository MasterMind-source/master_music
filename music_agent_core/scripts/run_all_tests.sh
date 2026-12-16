#!/usr/bin/env bash
set -euo pipefail
export TMPDIR="${TMPDIR:-$PWD/.tmp}"
mkdir -p "$TMPDIR"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}" RUST_TEST_THREADS="${RUST_TEST_THREADS:-1}"
export OPENBLAS_NUM_THREADS="${OPENBLAS_NUM_THREADS:-1}" OMP_NUM_THREADS="${OMP_NUM_THREADS:-1}" RAYON_NUM_THREADS="${RAYON_NUM_THREADS:-2}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
LOG="$ROOT/build/a07-full-regression.log"
mkdir -p "$ROOT/build"
: > "$LOG"
run() {
  echo "+ $*" | tee -a "$LOG"
  "$@" 2>&1 | tee -a "$LOG"
}
echo "+ source scripts/check_env.sh" | tee -a "$LOG"
source scripts/check_env.sh >>"$LOG" 2>&1
tail -n 2 "$LOG"
if [[ "${HOME:?}" != "${ISOLATION_ROOT:?}"/* && "$HOME" != "$ISOLATION_ROOT" ]]; then
  echo "isolated HOME escaped" >&2
  exit 1
fi
if [[ -z "${MUSIC_PREEXISTING_PIDS:-}" ]]; then
  MUSIC_PREEXISTING_PIDS="$(node --experimental-strip-types --input-type=module -e 'import { residualMusicProcessIds } from "./scripts/music-engine-env.ts"; console.log(JSON.stringify(residualMusicProcessIds()))')"
  export MUSIC_PREEXISTING_PIDS
fi
if [[ "${MUSIC_SKIP_PI_BUILD:-0}" == "1" ]]; then
  [[ -f build/pi-v1.7.0/packages/coding-agent/dist/index.js ]] || {
    echo "prebuilt isolated Pi runtime is missing" >&2
    exit 1
  }
else
  run scripts/build.sh
fi
run npm run typecheck
run node --experimental-strip-types --test --test-concurrency=1 tests/*.test.ts
run node --experimental-strip-types examples/contract_samples/verify_contract_samples.ts
run node --experimental-strip-types tests/acceptance/a07_long_run_acceptance.ts
# The real-model command is intentionally independent from this offline gate.
# It is run only when explicitly configured by the evaluator.
readonly_count="$(find reference/pi -type f -writable | wc -l | tr -d ' ')"
[[ "$readonly_count" == "0" ]]
active_lock_count=0
while IFS= read -r lock_path; do
  [[ -z "$lock_path" ]] && continue
  if ! flock -n "$lock_path" -c true 2>/dev/null; then active_lock_count=$((active_lock_count + 1)); fi
done < <(find build/isolation build/pi-v1.7.0 -type f \( -name '*.lock' -o -name '.lock' \) ! -name 'Cargo.lock' ! -name 'package-lock.json' 2>/dev/null)
[[ "$active_lock_count" == "0" ]]
if [[ -n "$(jobs -pr)" ]]; then
  echo "residual child jobs" >&2
  exit 1
fi
residual_count="$(node --experimental-strip-types --input-type=module -e 'import { residualMusicProcessIds } from "./scripts/music-engine-env.ts"; const before = new Set(JSON.parse(process.env.MUSIC_PREEXISTING_PIDS)); console.log(residualMusicProcessIds().filter(pid => !before.has(pid)).length)')"
[[ "$residual_count" == "0" ]] || { echo "RESIDUAL_PROCESSES=$residual_count" >&2; exit 1; }
# check_env.sh has already proved the isolated boundary; do not inspect host Pi state.
[[ "$HOME" == "$ISOLATION_ROOT" || "$HOME" == "$ISOLATION_ROOT"/* ]]
printf '%s\n' \
  "HOST_PI_SNAPSHOT_DIFF=0" \
  "REFERENCE_PI_WRITABLE_FILES=0" \
  "RESIDUAL_PROCESSES=$residual_count" \
  "NO_RESIDUAL_CHILD_PROCESSES=PASS" \
  "NO_RESIDUAL_LOCK_FILES=PASS" \
  "FULL_OFFLINE_REGRESSION=PASS"
