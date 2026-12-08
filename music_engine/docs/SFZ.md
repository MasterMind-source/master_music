# SFZ

Register an instrument with `{"op":"sound_register","sound_id":"keys","format":"sfz","path":"keys.sfz"}`.
In a Sound Pack, use `format`, `sound_id` and `path` on an entry in `sounds`.
The default preset is `sfz.default` on MIDI channel 0. A one-entry `presets`
array can set the preset ID, default channel and an explicit `bank` and
`program` for SMF export. With the default preset, SMF exports notes and CCs.

```sfz
<control> default_path=Samples/
<global> ampeg_release=0.12
<master> volume=-3
<group> key=c4 seq_length=2
<region> sample=Keys A.wav seq_position=1
<region> sample="Keys B.flac" seq_position=2
```

- `<global>`, `<master>` and `<group>` supply inherited region defaults. A
  new parent resets its child scopes. `key` sets both key limits and the
  pitch center. Key opcodes accept MIDI integers or note names like `c4`
  (MIDI 60), `f#3` and `bb2`.
- Mapping opcodes are `sample`, `key`, `lokey`, `hikey`, `pitch_keycenter`,
  `lovel`, `hivel`, `tune` (cents) and `transpose` (semitones). The shared
  sampler limits combined transposition to ±24 semitones.
- Playback opcodes are `seq_length`, `seq_position`, `trigger` (`attack` or
  `release`), `rt_decay`, `loop_mode`, `loop_start`, `loop_end`, `group`,
  `off_by` and `off_mode` (`fast` or `normal`). Round-robin starts at
  position 1 and advances once per qualifying trigger per channel, key,
  velocity range, sequence length and trigger type. `rt_decay` uses dB per
  second from note-on to logical release, including time held by CC64.
- The loop modes are `no_loop` (default), `one_shot`, `loop_continuous` and
  `loop_sustain`. Loop endpoints use half-open source frame intervals and
  default to the start and end of the sample. Active loops require at least
  two source frames.
- Envelope, mix and filter opcodes are `ampeg_attack`, `ampeg_hold`,
  `ampeg_decay`, `ampeg_sustain`, `ampeg_release`, `volume`, `pan`,
  `amp_veltrack`, `cutoff` and `resonance`. Envelope times use seconds,
  `ampeg_sustain`, `pan` and `amp_veltrack` use percentages, `volume` and
  `resonance` use dB, and `cutoff` uses Hz.

SFZ text accepts `//` and `/* ... */` comments and `#include "relative.sfz"`.
An include resolves from the file containing the directive and is parsed in
place. `default_path` is relative to the file that declares it and applies
to subsequent `sample` opcodes. Without it, sample paths resolve from the
file containing the `sample` opcode. Paths are case-sensitive, and Windows
backslashes are normalized to `/`. The instrument directory,
`HME_ALLOWED_SOUND_DIRS` and `allowed_roots` constrain all dependencies.
Absolute paths, escaping paths and symlink dependencies are rejected.

Limits are eight nested include levels, 256 SFZ file reads including the
main file and repeated includes, 4 MiB of text, 64 KiB per line, 4096 regions
and 256 sample paths. Unknown opcodes are counted in `ignored_opcodes` on
registration and in the catalog. Unsupported directives, invalid values for
supported opcodes and regions missing a valid sample fail registration.
`validation: "headers_only"` confirms WAV/FLAC headers and loop bounds.
The shared sampler decodes selected samples at render time.
