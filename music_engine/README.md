# music-engine

Independent Rust music engine with stdio JSONL and stateless CLI. Supports
transactional Sound Packs (SF2, WavKit and SFZ), calibrated native DSP
(EQ/reverb/compression/saturation/limiter), analytic tempo maps, continuous
automation, SMF Format 1, declarative projects, caller-owned WAV/FLAC audio
regions, and concurrent Master/stem bundles. Realtime transport and LV2 are
not enabled; no external DAW process or runtime is required.

Build: `cargo build --release --locked`. Test: `cargo test --locked`.
Run: `target/release/music-engine` and send one JSON object per stdin line.

`HME_SOUND_REGISTRY` selects an optional atomic, flock-protected registry;
unset/empty uses memory only. `HME_ALLOWED_SOUND_DIRS` optionally limits custom
sound paths to a list of directories separated by `:` on Unix (including macOS)
or `;` on Windows. `HME_FLUIDR3_GM_SF2` selects the GM font.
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

See the [project format contract](../contracts/engine-integration/PROJECT_2.md)
for Schema 1.0 and 2.0. The [WavKit](docs/WAVKIT.md) and
[SFZ](docs/SFZ.md) guides cover sample formats, playback and resource rules.

### Vocal production

The engine streams local WAV/FLAC imports up to 512 MiB and serves layered
waveform windows for zoomed views. Clip trims, slip, gain, fades and
complementary crossfades update the project non-destructively. Undo keeps the
source media on disk.

Vocal analysis, pitch and timing correction, denoising and mixing use classical
DSP with zero local neural networks. Pitch analysis uses pure-Rust `pYIN`.
Real-time local dry previews during drags use pure-Rust `TD-PSOLA`. Studio
retuning and rendering use WORLD with unvoiced consonant bypass. The pure-Rust
`noise_reduction` insert uses STFT/OLA and Ephraim–Malah spectral denoising with
a captured noise profile. The `deesser` insert uses 5–9 kHz split-band dynamic
processing. Vocal chains can combine these with high-pass filtering, EQ,
serial compression, full-band sidechain ducking and reverb.

WORLD is vendored from [mmorise/World](https://github.com/mmorise/World) in
`music_engine/vendor/world/` under the Modified BSD License. The source tree
retains `LICENSE.txt`, and desktop packages distribute the notice as
`resources/runtime/WORLD-LICENSE.txt`. Fedora Linux CI verifies RPM integrity
and package contents. See [package sources](../docs/PACKAGE_SOURCES.md#world-人声精修组件).

Final delivery uses an explicit vocal track set and renders one file per selected
form. The options are the full Master, instrumental, pre-insert dry vocal mix
and wet vocal mix with mix effects.
Every selected output must pass the full natural-tail true-peak check strictly
below −0.3 dBTP before the audio and `manifest.json` are published atomically to a
new directory. Nonlinear bus or Master processing can prevent stems from summing
to the original Master bit for bit.

### Schema 2.0 mixing

Check `discover().desktop_edit.mix_buses_v1` before sending a
`desktop_edit` with `action: "mix_composite"`. See the
[frozen payload and revision contract](../contracts/engine-integration/CANDIDATE_MIX.md).
Send one patch for all affected tracks and the Master. Omitted fields keep
their values. Each supplied effects or routing list replaces the corresponding
list, including when empty. The main view uses null transaction fields.

- Omitted return definitions provide wet `reverb` and `delay` buses. Explicit
  definitions replace both defaults. A post-fader send takes `track_id`
  (track or return), `bus_id` (return), and `gain_db`. A sidechain takes
  `source_id` and `target_id`. Its target needs a compressor. Send and
  detector edges must be acyclic together. An unselected key can drive a
  detector in a subset export while its audio edges stay disconnected.
  A nonempty `render_bundle.track_ids` array also scopes the Master to those
  tracks. An empty array requests the full Master without individual stems.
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

### Candidate Master audition

Check both `mix_v025_bus_auto_v1` flags in
[the 0.2.5 contract](../contracts/engine-integration/MIX_V025.md).
To enable `txn_preview_render`, the host launches the engine with
`MUSIC_TASK_ID`, `MUSIC_SESSION_GENERATION` and `HME_TXN_PREVIEW_DIR`.
The last variable names an existing private temporary directory dedicated to
that session. The host must own the stdio pipe exclusively and keep raw
requests from tools and other untrusted clients off it. Ordinary dispatch
and nested batches reject audition. JSON fields cannot opt in or set a path.

Resolve `artifact` relative to that directory. Retry with the entire original
request, including `request_id`. The engine rechecks the candidate and WAV
digest before replay and removes previews on edits, commit or abort.
The host can remove the session directory after the engine exits.

For Master WAVs, bundles and auditions, apply `suggested_master_trim_db`
only by issuing a new render with that value as `master_trim_db`. Check the
new true peak. This output trim leaves stems and the candidate unchanged.
With `verify_true_peak_before_commit: true`, commit meters the original
candidate with its full natural tail.
