# Shared by setup.sh and doctor.sh.

node_supported() {
  [[ "$1" =~ ^v([0-9]+)\. ]] && (( BASH_REMATCH[1] >= 24 ))
}

find_decoder() {
  local name="$1" dir
  local -a dirs=(/usr/bin /usr/local/bin /opt/homebrew/bin /bin)
  if [[ -n "${LOCALAPPDATA:-}" ]]; then
    dirs=("$LOCALAPPDATA/MasterMusic/decoders" "${dirs[@]}")
  fi
  if [[ -n "${MUSIC_DECODER_DIR:-}" ]]; then
    dirs=("$MUSIC_DECODER_DIR" "${dirs[@]}")
  fi
  if command -v "$name"; then
    return
  fi
  for dir in "${dirs[@]}"; do
    if [[ -f "$dir/$name" && -x "$dir/$name" ]]; then
      printf '%s\n' "$dir/$name"
      return
    fi
    if [[ -f "$dir/$name.exe" && -x "$dir/$name.exe" ]]; then
      printf '%s\n' "$dir/$name.exe"
      return
    fi
  done
  return 1
}
