#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
srcroot="$root/build/ardour-src-9.10"
inc="-I$srcroot -I$srcroot/libs -I$srcroot/libs/ardour -I$srcroot/libs/pbd -I$srcroot/libs/evoral -I$srcroot/libs/temporal -I$srcroot/libs/midi++2 -I$srcroot/libs/audiographer -I$srcroot/libs/ptformat -I$srcroot/libs/zita-resampler -I$srcroot/libs/zita-convolver -I$srcroot/libs/lua -I$srcroot/libs/libltc/ltc -I$srcroot/libs/tk/suil"
pkg="glibmm-2.4 giomm-2.4 libxml-2.0 lilv-0 sndfile libcurl libarchive liblo taglib aubio samplerate fftw3f jack"
g++ -std=c++20 -fPIC $inc $(pkg-config --cflags $pkg) -c "$root/src/e01_slice.cc" -o "$root/build/e01_slice.o"
b="$srcroot/build/libs"
libs="-L$b/ardour -L$b/midi++2 -L$b/evoral -L$b/temporal -L$b/audiographer -L$b/ptformat -L$b/pbd -L$b/tk/suil -L$b/zita-resampler -L$b/zita-convolver -L$b/lua -L$b/fluidsynth -L$b/libltc -Wl,-rpath,$b/ardour:$b/midi++2:$b/evoral:$b/temporal:$b/audiographer:$b/ptformat:$b/pbd:$b/tk/suil:$b/zita-resampler:$b/zita-convolver:$b/lua:$b/fluidsynth:$b/libltc"
g++ -std=c++20 "$root/build/e01_slice.o" $libs -lardour -lmidipp -levoral -ltemporal -laudiographer -lptformat -lpbd -lsuil $(pkg-config --libs $pkg) -ldl -lpthread -o "$root/build/e01_slice"
printf '%s\n' "Controller installed at $root/build/e01_slice"
