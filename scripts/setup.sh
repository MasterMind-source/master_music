#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
用法：scripts/setup.sh [--skip-desktop] [--force] [--no-download] [--help]

  --skip-desktop  仅准备引擎、集成层和终端工作台
  --force         重新执行各所选模块的 npm ci
  --no-download   不自动下载 SoundFont
  --help          显示帮助
HELP
}

desktop=1
force=0
download=1
for arg in "$@"; do
  case "$arg" in
    --skip-desktop) desktop=0 ;;
    --force) force=1 ;;
    --no-download) download=0 ;;
    --help) usage; exit 0 ;;
    *) printf '未知参数：%s\n' "$arg" >&2; usage >&2; exit 2 ;;
  esac
done

cd "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/environment.sh

missing=0
for tool in rustc cargo node npm; do
  if ! command -v "$tool" >/dev/null; then
    case "$tool" in
      rustc|cargo) hint='通过 rustup 安装 Rust stable（含 rustc 和 Cargo）。' ;;
      node|npm) hint='安装 Node.js 24 或更新版本，并确保 npm 在 PATH 中。' ;;
    esac
    printf '缺少 %s。%s\n' "$tool" "$hint" >&2
    missing=1
  fi
done
(( missing == 0 )) || exit 1
node_version="$(node --version 2>/dev/null || true)"
if ! node_supported "$node_version"; then
  printf 'Node.js 版本：%s。请安装 24 或更新版本。\n' "${node_version:-无法读取}" >&2
  exit 1
fi

if (( desktop && download )); then
  font="$(node scripts/soundfont.mjs --download)"
elif (( desktop )); then
  font="$(node scripts/soundfont.mjs)" || true
else
  font="$(node scripts/soundfont.mjs --quiet)" || true
fi
if [[ -n "$font" ]]; then
  printf 'SoundFont：%s\n' "$font"
fi
for decoder in ffmpeg ffprobe; do
  if location="$(find_decoder "$decoder")"; then
    printf '%s：%s\n' "$decoder" "$location"
  else
    printf '缺少 %s。安装 ffmpeg 软件包可启用参考曲分析。\n' "$decoder" >&2
  fi
done

modules=(music_integration music_agent_core)
if (( desktop )); then
  modules+=(music_desktop)
fi
for module in "${modules[@]}"; do
  lock="$module/package-lock.json"
  stamp="$module/node_modules/.setup-stamp"
  # Reuse dependencies previously installed by npm itself.
  installed="$stamp"
  if [[ ! -f "$installed" ]]; then
    installed="$module/node_modules/.package-lock.json"
  fi
  if (( force )) || [[ ! -d "$module/node_modules" || ! -f "$installed" || "$lock" -nt "$installed" ]]; then
    printf '安装 %s 的 npm 依赖…\n' "$module"
    npm --prefix "$module" ci
    touch "$stamp"
  else
    printf '复用 %s 的 npm 依赖。\n' "$module"
  fi
done

(cd music_engine && cargo build --release --locked)
npm --prefix music_integration run build

printf '\n'
if (( desktop )); then
  if [[ -n "$font" ]]; then
    HME_FLUIDR3_GM_SF2="$font" npm --prefix music_desktop run resources
    printf '\n准备完成。启动桌面：make desktop；构建安装包：make package\n'
  else
    printf '引擎与依赖已准备好。安装音色后可运行 make desktop 或 make package。\n'
  fi
else
  printf '终端依赖已准备好。准备桌面请运行 make setup，再运行 make desktop 或 make package。\n'
fi
printf '启动终端工作台：make tui\n'
