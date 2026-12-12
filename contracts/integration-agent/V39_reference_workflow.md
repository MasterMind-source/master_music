# V3.9 Reference workflow (additive implementation)

Scope: reviewed Phase 2 Steps 2A/2B. The V2 MCP surface retains ten tools. This document records the coordinated implementation, without changing the status of historical proposals.

`music_style` adds six actions, all project independent and disallowed at any depth in `music_batch`:

| Action | Inputs / result |
| --- | --- |
| `learn_reference_bundle` | Authorized `reference_path` or project `artifact`, optional source hash/range, provider, calibration, track confidence threshold. Returns a full validated bundle preview and `preview_id`; never saves. |
| `save_reference_bundle` | `preview_id`, optional overwrite/confidence acknowledgement. Commits the exact preview atomically. |
| `list_reference_bundles` | Returns manifests, including invalidation state. |
| `get_reference_bundle` | `bundle_id`; returns the full manifest, skeleton and bound Style/Form/Arranger assets. |
| `invalidate_reference_bundles` | Source SHA-256, analyzed range, full musical calibration overrides. Increments calibration revision and invalidates matching bundles and previews. |
| `suggest_reference_packs` | Exactly one of bundle/preview ID and optional public `pack_candidates`. Uses public engine catalog/pack metadata; suggestions are advisory and never authorize imports. |

The Integration library stores all bundle assets in `references/library.json`, published by one temporary-file fsync and rename. Existing Style/Form/Arranger list/get operations expose valid bundle assets. Invalidated assets remain available through bundle inspection for provenance, but disappear from production asset lookup. Previews are bounded and process local: reconnect/restart requires extracting again. A partial extraction returns `partial_failure`, completed/failed stages and an error code, without a preview token or any saved assets. Save cancellation/failure preserves previous bytes.

The version 1 skeleton retains every analyzed section/bar and complete normalized transcription track notes, confidence, stem identity, channel and program, before MIDI serialization. It stores the complete BeatGrid, extrapolation/pickup metadata and bar/quarter-note mapping. Fixed BPM MIDI does not preserve the original real-time tempo curve. Manifest provenance includes source hash, actual range, calibration revision/overrides, analyzer/provider versions and mounted weight hashes. Only confident tracks inform the arranger; draft evidence remains explicitly degraded.

When tempo estimation abstains on non-silent audio, a reference bundle with explicitly calibrated BPM and meter can use complete fixed-duration bars starting at the analyzed range boundary. The warning `fixed_bar_grid_from_calibration` identifies this path. The skeleton carries linear bar coordinates and leaves the observed BeatGrid absent. Choose an analysis range that begins on a downbeat before using these bars as arrangement evidence.

The optional `calibration.overrides.downbeat_seconds` is an absolute position in the source recording. It requires calibrated BPM and meter and must fall inside the analyzed range. It anchors the complete fixed-duration bars even when a pulse is detected. Source bar timestamps retain the offset. Changing or removing the mark uses the existing calibration revision and invalidation flow for that source and range.

Desktop segment analysis reuses the authorized original and reads it with `music_analyze` and an explicit time range. Each analyzed range of a source has its own calibration and saved bundle. With `include_harmony_sources`, `list_reference_bundles` exposes the analyzed range and contiguous known-chord ranges, using zero-based inclusive start and exclusive end bar indices. A bass preview receipt includes `source_range_seconds` from the first and last reference bars actually used. Integration revalidates those bars and the calibration revision before requesting an engine write.

New asset IDs permit dots and preserve legacy underscore/hyphen IDs. Bundle fields are optional workbench state only; no defaults or fields are added to historical invariant snapshots. Extraction, preview, suggestions, save and invalidation leave project revision/invariant hashes unchanged. Explicit generation and pack application are project writes using existing tool execution, authorization and lock checks.

TUI: `/imitate last` (or an authorized audio path) → inspect DNA and explanations → `/imitate save` (explicit `allow-low-confidence` if needed) → `/imitate use <pack_id>` → `/imitate generate` in an empty project → `/play`. Generation copies normalized skeleton notes through existing track/bind/edit tools. `/read fix` persists calibration and invalidates linked assets; on synchronization failure local reference selection is cleared and the error is visible. Pack import/apply still checks authorized roots, actual resources, revision and existing mutation guards in public paths. MIDI generation honors existing locked scopes; legacy pack binding semantics are preserved.
