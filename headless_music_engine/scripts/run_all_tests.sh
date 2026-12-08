#!/usr/bin/env bash
# Rebuild and run the complete independent E01-E07 plus E08 contract/R02 regression.
set -Eeuo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
log_dir=$(mktemp -d "${TMPDIR:-/tmp}/hme-regression.XXXXXX")
started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
engine_pids() {
  # Exclude the transient awk process itself: its -v pat argument contains the
  # absolute Engine path and would otherwise look like a leaked Engine.
  ps -eo pid=,args= | awk -v pat="$root/build/headless_engine" -v me="$$" '$1 != me && $0 !~ /awk/ && index($0, pat) {print $1}'
}
before_pids=$(engine_pids || true)

cleanup() {
  local rc=$?
  # Tests are expected to stop their own children. Never leave a child from this run behind.
  local leaked
  leaked=$(engine_pids || true)
  if [[ -n "$leaked" ]]; then
    while read -r pid _; do
      [[ -n "${pid:-}" ]] && kill "$pid" 2>/dev/null || true
    done <<< "$leaked"
    sleep 1
  fi
  if [[ $rc -ne 0 ]]; then
    printf 'REGRESSION=FAIL\nLOG_DIR=%s\n' "$log_dir" >&2
    for f in "$log_dir"/*.log; do
      [[ -f "$f" ]] || continue
      printf '\n===== %s (tail) =====\n' "$f" >&2
      tail -40 "$f" >&2 || true
    done
  fi
  rm -rf "$log_dir"
  exit "$rc"
}
trap cleanup EXIT INT TERM

run_step() {
  local name=$1
  shift
  printf '==> %s\n' "$name"
  if ! "$@" >"$log_dir/$name.log" 2>&1; then
    printf 'FAILED: %s (see %s/%s.log)\n' "$name" "$log_dir" "$name" >&2
    return 1
  fi
  cat "$log_dir/$name.log"
}

cd "$root"
# Every build and client runs without a graphical session.
run_step build_ardour env -u DISPLAY -u WAYLAND_DISPLAY bash scripts/build.sh
run_step build_controller env -u DISPLAY -u WAYLAND_DISPLAY bash scripts/build_controller.sh
run_step build_engine env -u DISPLAY -u WAYLAND_DISPLAY bash scripts/build_engine.sh
run_step e01 env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e01_client.py --binary build/e01_slice --session "$log_dir/e01-session"
run_step e02 env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e02_client.py --binary build/headless_engine
run_step e03 env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e03_client.py --binary build/headless_engine
run_step e04 env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e04_client.py --binary build/headless_engine
run_step e05 env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e05_client.py --binary build/headless_engine
run_step e06 env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e06_client.py --binary build/headless_engine
run_step e07 env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/acceptance/e07_one_minute_piece.py --binary build/headless_engine
run_step contract_samples env -u DISPLAY -u WAYLAND_DISPLAY python3 examples/contract_samples/run_contract_samples.py --binary build/headless_engine
run_step minimal_r02 env -u DISPLAY -u WAYLAND_DISPLAY python3 examples/contract_samples/minimal_r02.py --binary build/headless_engine
run_step e08_hardening env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e08_hardening_client.py --binary build/headless_engine
run_step e09 env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e09_client.py --binary build/headless_engine
run_step e11_sound_registry env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e11_sound_registry_client.py --binary build/headless_engine

if rg -n 'SessionHandleRef' "$log_dir"; then
  echo 'SessionHandleRef warning detected' >&2
  exit 1
fi

# No process or project lock created by this run may survive. Existing unrelated
# PIDs are tolerated and reported; any newly observed engine is a failure.
after_pids=$(engine_pids || true)
# A shutdown response can precede the final Ardour teardown by a short interval.
# Give already-finished clients a bounded grace period before declaring a leak.
for _ in $(seq 1 20); do
  [[ -z "$after_pids" ]] && break
  sleep 0.25
  after_pids=$(engine_pids || true)
done
new_pids=''
while read -r pid _; do
  [[ -z "${pid:-}" ]] && continue
  if ! grep -qx "$pid" <(printf '%s\n' "$before_pids" | awk '{print $1}'); then
    new_pids+="$pid "
  fi
done <<< "$after_pids"
if [[ -n "$new_pids" ]]; then
  echo "engine processes remain: $new_pids" >&2
  ps -eo pid=,ppid=,stat=,args= | awk -v pat="$root/build/headless_engine" 'index($0, pat) {print}' >&2 || true
  exit 1
fi
locks=$(find "$root" -type f \( -name '.*.headless_engine.lock' -o -name '.headless_active_op.json' \) -print)
if [[ -n "$locks" ]]; then
  echo "engine lock files remain:" >&2
  printf '%s\n' "$locks" >&2
  exit 1
fi

printf 'REGRESSION=PASS\nSTARTED_AT=%s\nCOMPLETED_AT=%s\nSTEPS=build_ardour,build_controller,build_engine,e01,e02,e03,e04,e05,e06,e07,contract_samples,minimal_r02,e08_hardening,e09,e11_sound_registry\nSESSION_HANDLE_REF_WARNINGS=0\nENGINE_PROCESSES_REMAINING=0\nENGINE_LOCK_FILES_REMAINING=0\n' "$started_at" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
