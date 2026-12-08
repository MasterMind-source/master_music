# I00/I01 MCP Slice Design

Integration is split into a protocol independent core and a thin MCP transport. `EngineAdapter` is the only component that starts the prebuilt headless engine; it strips GUI variables, selects Dummy/JACK at startup, buffers JSONL lines, performs ping/discover health checks, maps provider errors to seven public classes, and treats timeout/exit as `uncertain` with `RECOVERY_REQUIRED`. `Sandbox` owns opaque session to project mappings and relative artifact checks. `MusicService` composes lifecycle, editing, protection evidence, conversion, export, audition and batch operations.

## Contract mapping

| EIP-001 | AIP-001 / core |
|---|---|
| `request_id`, `op`, `status`, `result` | `Envelope`, operation replay cache |
| `session_id`, `track_id`, `sound_id`, `preset_id`, relative `artifact` | opaque references and sandbox safe paths |
| `timeline_set`, `midi_edit`, `midi_range_replace` | `music_set_timeline`, `music_midi_edit`, `music_midi_range_replace` |
| `save`, `close`, `open`, `session_summary` | lifecycle tools and revision fence |
| `error_category` six provider classes | seven classes adds `partial_failure` for batch |
| Dummy play unavailable | `music_audition` returns unavailable plus offline export hint |

The adapter preserves provider `error_code`, maps missing fields to `execution_failed`, and rejects stale local `expected_revision`. Every mutating request is operation-id cached and the adapter is single writer.

## MCP tools

The sixteen names are `music_discover`, `music_sound_catalog`, `music_session_summary`, `music_create_project`, `music_open_project`, `music_save_verify`, `music_close_project`, `music_set_timeline`, `music_create_track`, `music_bind_sound`, `music_midi_edit`, `music_midi_range_replace`, `music_mix_update`, `music_export_artifact`, `music_audition`, and `music_batch`.

## Security invariants

Only generated project directories below `WORKSPACE` are passed to Engine. Absolute artifact paths, `..`, symlinks and hardlinks are rejected. Export responses contain relative artifact names and WAV metadata plus SHA-256. Recursive response scanning redacts host paths and `route_pbd_id`; diagnostics use stderr.

## Extension points

Provider registration is isolated in `ProviderRegistry` and returns version, TTL and a capability fingerprint. Analysis and model providers can implement the same `Provider` interface without changing the core. A future AIP JSONL or HTTP shell can call `MusicService` directly while retaining the same envelopes, revision fences, sandbox and protection evidence.

## I02 Additions

- **GM presets, Channel 10 drums & MIDI CC passthrough**: `music_sound_catalog` and `music_bind_sound` expose `category` and `midi_channel`; `music_midi_edit` and `music_midi_range_replace` validate and forward `cc` (`controller` 0–127, `beat` ≥ 0, `value` 0–127, optional `channel`).
- **Real `expression` protection diff**: `packages/core/protection.ts` now compares out-of-range target CC and all non-target track CC events before/after `music_midi_range_replace`, failing `passed=false` on any out-of-scope CC mutation.
- **Sliced `music_session_summary`**: Supports optional `track_id` and half-open `[start_bar, end_bar)` / `[start_beat, end_beat)` filtering when `include_notes: true` to cut token overhead for long sessions.
- **Safe default WAV range**: `music_export_artifact` honors explicit ranges and safely falls back to `[0, max_track_end_beat + 2]` when omitted, removing any need for consumer-side hardcoded range overrides.
