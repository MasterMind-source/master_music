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

### Schema 2.0 mixing

Check `discover().desktop_edit.mix_buses_v1` before sending a
`desktop_edit` with `action: "mix_composite"`. See the
[frozen payload and revision contract](../contracts/engine-integration/CANDIDATE_MIX.md).
Send one patch for all affected tracks and the master. Omitted fields keep
their values. Each supplied effects or routing list replaces the corresponding
list, including when empty. The main view uses null transaction fields.

- Omitted return definitions provide wet `reverb` and `delay` buses. Explicit
  definitions replace both defaults. A post-fader send takes `track_id`
  (track or return), `bus_id` (return), and `gain_db`. A sidechain takes
  `source_id` and `target_id`. Its target needs a compressor. Send and
  detector edges must be acyclic together. An unselected key can drive a
  detector in a subset export while its audio edges stay disconnected.
  A nonempty `render_bundle.track_ids` array also scopes the master to those
  tracks. An empty array requests the full master without individual stems.
- EQ bands `low`, `band1` through `band4`, and `high` accept `_freq` (Hz),
  `_q`, `_gain` (dB) and `_type`. Values 0 through 6 select low shelf,
  peak, high shelf, high pass, low pass, notch and band pass respectively.
  The compressor accepts `detector_hpf_hz`. The `ms_width` effect accepts
  `width` and `mono_below_hz`.
- Automatic tails include paths through returns, with a 60-second cap.
  Check `tail_truncated` or request `tail_seconds: 0` for exact windows.
  Schema 1.0 keeps its original Freeverb, limiter and tail calculations.
- WAV metrics include `ebu_r128`. Integrated loudness is null without a
  gated 400 ms window. Short clips still report RMS and 4× true peak.
  The loudness gate never suppresses true peak. A zero signal reports
  −120 dBTP. Six zero frames flush the meter without extending the audio.
- Projects containing `saturation` require Master Music 0.2.1 or later,
  even when bypassed. Check `discover().desktop_edit.saturation_fx_v1`.
  Schema 1.0 rejects this insert. Master Music 0.2.0 rejects the unknown
  effect on open and must leave the project intact.
