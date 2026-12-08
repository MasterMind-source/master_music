#!/usr/bin/env bash
set -euo pipefail
sample_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$sample_dir/../.."
exec node --experimental-strip-types examples/contract_samples/verify_contract_samples.ts
