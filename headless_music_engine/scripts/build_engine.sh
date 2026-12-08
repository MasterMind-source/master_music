#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
srcroot="$root/build/ardour-src-9.10"
inc="-I$root/src -I$srcroot -I$srcroot/build/libs/ardour -I$srcroot/libs -I$srcroot/libs/ardour -I$srcroot/libs/pbd -I$srcroot/libs/evoral -I$srcroot/libs/temporal -I$srcroot/libs/midi++2 -I$srcroot/libs/audiographer -I$srcroot/libs/ptformat -I$srcroot/libs/zita-resampler -I$srcroot/libs/zita-convolver -I$srcroot/libs/lua -I$srcroot/libs/libltc/ltc -I$srcroot/libs/tk/suil"
pkg="glibmm-2.4 giomm-2.4 libxml-2.0 lilv-0 sndfile libcurl libarchive liblo taglib aubio samplerate fftw3f jack"
for unit in json_util midi_edit audio_import sound_catalog mix_control transport_export headless_engine; do
  g++ -std=c++20 -O2 -fPIC -DWAF_BUILD -DUSE_TLSF=1 $inc $(pkg-config --cflags $pkg) -c "$root/src/$unit.cc" -o "$root/build/$unit.o"
done
b="$srcroot/build/libs"
libs="-L$b/ardour -L$b/midi++2 -L$b/evoral -L$b/temporal -L$b/audiographer -L$b/ptformat -L$b/pbd -L$b/tk/suil -L$b/zita-resampler -L$b/zita-convolver -L$b/lua -L$b/fluidsynth -L$b/libltc -Wl,-rpath,$b/ardour:$b/midi++2:$b/evoral:$b/temporal:$b/audiographer:$b/ptformat:$b/pbd:$b/tk/suil:$b/zita-resampler:$b/zita-convolver:$b/lua:$b/fluidsynth:$b/libltc"
g++ -std=c++20 "$root/build/headless_engine.o" "$root/build/json_util.o" "$root/build/midi_edit.o" "$root/build/audio_import.o" "$root/build/sound_catalog.o" "$root/build/mix_control.o" "$root/build/transport_export.o" $libs -lardour -lmidipp -levoral -ltemporal -laudiographer -lptformat -lpbd -lsuil $(pkg-config --libs $pkg) -ldl -lpthread -o "$root/build/headless_engine"
printf '%s\n' "Engine installed at $root/build/headless_engine"
