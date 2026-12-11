# music-engine

Independent Rust music engine with stdio JSONL and stateless CLI. Wave 2 adds
transactional Sound Packs, calibrated native EQ/reverb/compression, analytic tempo
maps, continuous automation, SMF Format 1, declarative projects and concurrent
master/stem bundles. Wave B2 supports SF2, WavKit and SFZ in the same Sound Pack.
Wave 1 directory projects, MIDI/CC, SF2 and caller-owned
WAV/FLAC remain compatible. Realtime transport and LV2 remain unavailable.
No Ardour process or runtime is required.

Build: `cargo build --release --locked`. Test: `cargo test --locked`.
Run: `target/release/music-engine` and send one JSON object per stdin line.

`HME_SOUND_REGISTRY` selects an optional atomic, flock-protected registry;
unset/empty uses memory only. `HME_ALLOWED_SOUND_DIRS` optionally limits custom
sound paths to a colon-separated list of directories. `HME_FLUIDR3_GM_SF2` selects the GM font;
`HME_AUDIO_BACKEND=jack` exits immediately with an unavailable diagnostic.
All relative paths resolve against inherited cwd. Public artifacts use safe names.

SMF export keeps each track’s notes, controllers and program changes on independent
channels. Channel 10 (zero-based 9) stays reserved for drums. When a single port
cannot accommodate all tracks, the file uses MIDI Port meta events. Playback of
those additional tracks requires a player with multi-port support.

The vendored SoundFont reader bounds RIFF chunks, Hydra tables and sample offsets
before loading PCM. OxiSynth shares immutable preset, instrument and sample data
across tracks. SF2, WavKit and SFZ share a 1 GiB process residency budget with
512 MiB ceilings per instrument and per render. Offline rendering
advances 8192 frames at a time and stages each WAV until DSP and metrics finish.
Synth internal reverb/chorus remain disabled; project FX use native DSP. Internal synthesis retains the accepted
64-sample granularity. Upstream licenses and sources are retained in `vendor/`.

Wave 0 remains an ignored, external read-only acceptance baseline. See
`docs/WAVE1_ACCEPTANCE_REPORT.md` and `docs/WAVE2_ACCEPTANCE_REPORT.md` for evidence.
See `docs/WAVE2_PROTOCOL.md` for schemas, CLI commands, metrics and recovery behavior.
See `docs/WAVKIT.md` for WavKit registration, playback and residency rules.
See `docs/SFZ.md` for the supported SFZ syntax and path rules.
`python3 scripts/wave2_e2e.py` reproduces the two local four-SF2 arrangements;
large WAVs stay under ignored `.local/wave2/` and are never committed.
