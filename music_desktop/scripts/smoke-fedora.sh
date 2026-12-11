#!/usr/bin/env bash
# Install only into a disposable root; the workstation package database is read-only.
set -euo pipefail
package=$(realpath "${1:?Pass the generated Fedora RPM}")
here=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
root="$scratch/root"
fixtures="$root/home/test"
mkdir -p "$fixtures"
run_test_rpm() {
  bwrap --unshare-user --uid 0 --gid 0 --cap-add CAP_SYS_CHROOT --ro-bind / / \
    --bind "$root" "$root" --dev /dev --proc /proc -- \
    rpm --noplugins --root "$root" --nodeps --noscripts "$@"
}
run_test_rpm -i "$package"
rpm --root "$root" -q master-music-desktop
exe="$root/usr/lib/master-music-desktop/master-music-desktop"
MUSIC_SMOKE_FIXTURE_PARENT="$fixtures" xvfb-run -a node "$here/scripts/smoke-installed.mjs" "$exe"
find "$fixtures" -name project.mproj.json -print0 | sort -z | xargs -0 -r sha256sum > "$scratch/manifests"
test -s "$scratch/manifests"
run_test_rpm -U --replacepkgs "$package"
sha256sum --check "$scratch/manifests"
run_test_rpm -e master-music-desktop
test ! -e "$exe"
sha256sum --check "$scratch/manifests"
printf '%s\n' 'PASS: same-version reinstall and uninstall preserved the test projects.'
