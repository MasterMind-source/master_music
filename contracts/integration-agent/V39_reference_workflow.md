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

Manual audio calibration accepts **2/4, 3/4, 4/4, 5/4, 6/8, 7/8 and 12/8**. Fact analysis accepts the same meter hints. Automatic meter detection remains limited to 2/4, 3/4 and 4/4. A hint sets the meter for analysis while pulse estimation still uses the recording.

Explicit BPM and meter take priority over the reader and transcription trackers. The resulting grid has `source: manual` and its anchors are marked unobserved. Complete bars start at the marked downbeat or at the analyzed range boundary. Bar, note, CC and pitch-bend coordinates use quarter-note beats elapsed from the analyzed range boundary. An empty project can adopt the source BPM and meter on import. Import into an existing project maps elapsed seconds onto the project's timeline.

Arrangement generation follows the selected realizer's `supported_meters`. The extended analysis whitelist does not extend specialized realizer coverage. Full rearrangement continues to reject variable-meter projects with `rearrange_requires_fixed_meter`.

The optional `calibration.overrides.downbeat_seconds` is an absolute position in the source recording. It requires calibrated BPM and meter and must fall inside the analyzed range. It anchors the complete fixed-duration bars even when a pulse is detected. Source bar timestamps retain the offset. Changing or removing the mark uses the existing calibration revision and invalidation flow for that source and range.

Desktop segment analysis reuses the authorized original and reads it with `music_analyze` and an explicit time range. Each analyzed range of a source has its own calibration and saved bundle. With `include_harmony_sources`, `list_reference_bundles` exposes the analyzed range and contiguous known-chord ranges, using zero-based inclusive start and exclusive end bar indices. A bass preview receipt includes `source_range_seconds` from the first and last reference bars actually used. Integration revalidates those bars and the calibration revision before requesting an engine write.

New asset IDs permit dots and preserve legacy underscore/hyphen IDs. Bundle fields are optional workbench state only; no defaults or fields are added to historical invariant snapshots. Extraction, preview, suggestions, save and invalidation leave project revision/invariant hashes unchanged. Explicit generation and pack application are project writes using existing tool execution, authorization and lock checks.

TUI: `/imitate last` (or an authorized audio path) → inspect DNA and explanations → `/imitate save` (explicit `allow-low-confidence` if needed) → `/imitate use <pack_id>` → `/imitate generate` in an empty project → `/play`. Generation copies normalized skeleton notes through existing track/bind/edit tools. `/read fix` persists calibration and invalidates linked assets; on synchronization failure local reference selection is cleared and the error is visible. Pack import/apply still checks authorized roots, actual resources, revision and existing mutation guards in public paths. MIDI generation honors existing locked scopes; legacy pack binding semantics are preserved.

## MIDI references (manifest v2)

The v1 library envelope accepts both v1 audio and v2 MIDI manifests. Existing Style, Form, Arranger, bass preview and pack matching consumers use only valid audio bindings. Desktop restores either source through the same workbench pointer and get/list actions. The audio range calibration and MIDI calibration indexes are independent.

- For MIDI, `music_style.learn_reference_bundle` takes a task-private `staged_ref` and `source_sha256`. Desktop disposes the staged file after the preview. Source paths, decoder options and providers are excluded. The skeleton retains the original SMF clock, maps, logical tracks, ticks and quarter-note positions.
- To recompute, send `midi_overrides` with one `preview_id` or `bundle_id`. The object replaces the override set. Optional BPM and meter each replace the corresponding map with a constant. Leading trim accepts `none`, `bar` or `first_note`. Chord overrides use one-based calibrated bar numbers. Saving a changed calibration advances the version for that SHA and invalidates earlier versions. Recomputing a preview alone leaves saved assets untouched.
- `fact_profile.event_source` is `midi`. The harmony array covers every calibrated bar. Each key contributes only its overlap with that bar, in quarter notes. Percussion channel 10 is excluded. The lowest key, major/minor triad estimate and coverage-based confidence remain separate from manual edits. Insufficient evidence yields `N`.
- `import_reference_tracks` uses zero-based logical indexes, the calibrated beat timeline and the same exact GM lookup, undoable Lite merge and v2 receipt checks as direct MIDI import. A nonempty project retains its own maps.
- `export_reference_fact_draft` groups 16 bars per section. Each row contains bar number, 12 independently rounded duration shares from C to B (two hexadecimal digits per share, 255 means 100%), lowest key, chord and confidence percent. A star marks a manual override. Silent bars have zero weights. Project Skill IDs are stable per source. Saving clears mode and pins even for identical content. The complete UTF-8 file including serialized frontmatter must fit 8192 bytes. Oversize drafts fail without replacing the previous file.
