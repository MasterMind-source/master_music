# WavKit

Register a kit with `{"op":"sound_register","sound_id":"studio","format":"wavkit","path":"drums"}`.
The path may name a JSON manifest or a directory containing `kit.json`. In a
Sound Pack, add the same `format`, `sound_id` and `path` fields to an item
in `sounds`. Pack exports contain registry references. Discover advertises
formats and sampler MIDI events in `sound_capabilities`.

```json
{
  "name": "Studio Drums",
  "version": 1,
  "zones": [
    {"note": 46, "sample": "hats/open.wav", "choke_group": 1},
    {"note": 42, "sample": "hats/closed.flac", "choke_group": 1},
    {"note": 36, "sample": "kick/soft.wav", "hivel": 70},
    {"note": 36, "sample": "kick/hard-a.wav", "lovel": 71, "rr_group": 1, "seq_length": 2, "seq_position": 1},
    {"note": 36, "sample": "kick/hard-b.wav", "lovel": 71, "rr_group": 1, "seq_length": 2, "seq_position": 2}
  ]
}
```

- The default preset is `wavkit.default` on MIDI channel 9. A custom preset can
  set its ID and default channel with a one-entry `presets` array. Provide both
  numeric `bank` and `program` for explicit SMF program selection. Otherwise
  SMF exports the track's notes and CCs without generating bank or program
  messages. WavKit-only projects support 8–192 kHz. A project with SF2 is
  limited to 96 kHz.
- `key` aliases `note`. Optional `lokey`, `hikey` and `pitch_keycenter`
  default to `note`. Velocity bounds default to 1–127. Each matching layer
  plays in manifest order. RR starts at position 1 and advances once per
  qualifying trigger, independently per channel and attack/release type.
  An omitted or zero `rr_group` scopes sequencing to key and velocity bounds
  with the same sequence length.
- Optional gain is in dB, tuning in cents, pan in −1…1, and
  `amp_veltrack` in −1…1. `ampeg_attack`, `ampeg_hold`, `ampeg_decay` and
  `ampeg_release` are seconds and `ampeg_sustain` is linear. `decay_ms`
  provides a one-shot decay to zero by default. `cutoff` is in Hz and
  `resonance` in dB. `choke_group` sets both `group` and `off_by`.
  You can specify them independently for directional choke. Fast choke
  fades over 5 ms, and normal choke uses the zone release time with a
  5 ms minimum.
- `loop_mode` defaults to `one_shot`. `no_loop` honors note release.
  `loop_continuous` loops through the release envelope. `loop_sustain` exits
  at logical release. If release lands in the overlap, playback completes
  that blend before continuing through the remaining sample. Loop endpoints
  are source frames in a half-open interval. Combined key and tuning
  transposition is limited to ±24 semitones.
- Note-off matches the oldest held instance of the same key and channel.
  Velocity-zero note-on acts as note-off. CC64 values below 64 release pending
  notes in physical note-off order. CC123 releases pending and held notes in
  onset order. The release zone uses the original velocity, once per logical
  release. `rt_decay` is dB per second since note-on, including pedal hold.
  CC7, CC10 and CC11 default to 100, 64 and 127 and update active voices.
  Choke and voice stealing fade audio independently of note release.

Sample paths are relative to the kit's directory. The kit and samples must
satisfy the engine sound roots and any `allowed_roots` specified at
registration or pack import. The instrument root also applies to every sample, including when a pack allows external kit
paths. Registration validates up to 256 total files and 4096 zones with
`validation: "headers_only"`. WAV and FLAC must declare a finite frame count
and have one or two channels. Replace assets with an explicit sound update to
accept their new identity. During playback only selected samples are decoded,
using the descriptors validated for the render.

Budget failures return `resource_budget_exceeded` with `scope`,
`limit_bytes` and `requested_bytes`. Process-level contention is retryable.
The engine accounts for decode and resampling scratch in the process budget
and retains charges on PCM pinned by active renders. Failed preparation
leaves existing output files intact.
