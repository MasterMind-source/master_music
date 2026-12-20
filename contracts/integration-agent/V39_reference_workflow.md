# Reference workflow

Analyze and calibrate a reference to preview a bundle of reusable musical material. A saved bundle links that material to its source and calibration so it can be inspected or used in a later arrangement.

## Reference bundle actions

Use these six `music_style` actions without a project session or a `music_batch` wrapper. Nested calls inside `music_batch` are also rejected.

| Action | Inputs / result |
| --- | --- |
| `learn_reference_bundle` | Authorized `reference_path` or project `artifact`, optional source hash/range, provider, calibration, track confidence threshold. Returns a full validated bundle preview and `preview_id`; never saves. |
| `save_reference_bundle` | `preview_id`, optional overwrite/confidence acknowledgement. Commits the exact preview atomically. |
| `list_reference_bundles` | Returns manifests, including invalidation state. |
| `get_reference_bundle` | `bundle_id`; returns the full manifest, skeleton and bound Style/Form/Arranger assets. |
| `invalidate_reference_bundles` | Source SHA-256, analyzed range, full musical calibration overrides. Increments calibration revision and invalidates matching bundles and previews. |
| `suggest_reference_packs` | Exactly one of bundle/preview ID and optional public `pack_candidates`. Uses public engine catalog/pack metadata; suggestions are advisory and never authorize imports. |

The Integration library publishes each bundle and its assets atomically in `references/library.json`. Style, Form and Arranger list/get operations expose valid bundle assets. Inspect an invalidated bundle to see its provenance. Invalidated assets are excluded from arrangement lookup. Previews are bounded and local to the running process. Extract again after reconnecting or restarting. A partial extraction returns `partial_failure`, the completed and failed stages, and an error code. It produces no preview token or saved assets. Canceling or failing a save preserves the previous saved bundle.

## Audio references and calibration

The version 1 skeleton retains every analyzed section/bar and complete normalized transcription track notes, confidence, stem identity, channel and program, before MIDI serialization. It stores the complete BeatGrid, extrapolation/pickup metadata and bar/quarter-note mapping. Fixed BPM MIDI does not preserve the original real-time tempo curve. Manifest provenance includes source hash, actual range, calibration revision/overrides, analyzer/provider versions and mounted weight hashes. Only confident tracks inform the arranger; draft evidence remains explicitly degraded.

Manual audio calibration accepts **2/4, 3/4, 4/4, 5/4, 6/8, 7/8 and 12/8**. Fact analysis accepts the same meter hints. Automatic meter detection remains limited to 2/4, 3/4 and 4/4. A hint sets the meter for analysis while pulse estimation still uses the recording.

Explicit BPM and meter take priority over the reader and transcription trackers. The resulting grid has `source: manual` and its anchors are marked unobserved. Complete bars start at the marked downbeat or at the analyzed range boundary. Bar, note, CC and pitch-bend coordinates use quarter-note beats elapsed from the analyzed range boundary. An empty project can adopt the source BPM and meter on import. Import into an existing project maps elapsed seconds onto the project's timeline.

Check the selected realizer's `supported_meters` before generating an arrangement. Analysis and arrangement generation have independent meter support. Full rearrangement rejects variable-meter projects with `rearrange_requires_fixed_meter`.

The optional `calibration.overrides.downbeat_seconds` is an absolute position in the source recording. It requires calibrated BPM and meter and must fall inside the analyzed range. It anchors the complete fixed-duration bars even when a pulse is detected. Source bar timestamps retain the offset. Changing or removing the mark uses the existing calibration revision and invalidation flow for that source and range.

Desktop segment analysis reuses the authorized original and reads it with `music_analyze` and an explicit time range. Each analyzed range of a source has its own calibration and saved bundle. With `include_harmony_sources`, `list_reference_bundles` exposes the analyzed range and contiguous known-chord ranges, using zero-based inclusive start and exclusive end bar indices. A bass preview receipt includes `source_range_seconds` from the first and last reference bars actually used. Integration revalidates those bars and the calibration revision before requesting an engine write.

Asset IDs allow dots and continue to accept underscores and hyphens. The workbench stores reference selection separately from project revisions and invariant snapshots. Generating an arrangement or applying a pack writes to the project and requires authorization, a matching revision and a lock check.

In the terminal, run `/imitate last` or pass an authorized audio path to `/imitate`. Review the extracted material and its confidence, then run `/imitate save` with explicit `allow-low-confidence` if needed. Use `/imitate use <pack_id>` to select a pack, `/imitate generate` to write the normalized notes into an empty project and `/play` to audition. The pack operation checks authorized roots and resource availability. Use `/read fix` to save a calibration and invalidate linked assets. If synchronization fails, the terminal reports the error and clears the local reference selection.

## MIDI references (manifest v2)

The v1 library envelope accepts both v1 audio and v2 MIDI manifests. Existing Style, Form, Arranger, bass preview and pack matching consumers use only valid audio bindings. Desktop restores either source through the same workbench pointer and get/list actions. The audio range calibration and MIDI calibration indexes are independent.

- For MIDI, `music_style.learn_reference_bundle` takes a task-private `staged_ref` and `source_sha256`. Desktop disposes the staged file after the preview. Source paths, decoder options and providers are excluded. The skeleton retains the original SMF clock, maps, logical tracks, ticks and quarter-note positions.
- To recompute, send `midi_overrides` with one `preview_id` or `bundle_id`. The object replaces the override set. Optional BPM and meter each replace the corresponding map with a constant. Leading trim accepts `none`, `bar` or `first_note`. Chord overrides use one-based calibrated bar numbers. Saving a changed calibration advances the version for that SHA and invalidates earlier versions. Recomputing a preview alone leaves saved assets untouched.
- `fact_profile.event_source` is `midi`. The harmony array covers every calibrated bar. Each key contributes only its overlap with that bar, in quarter notes. Percussion channel 10 is excluded. The lowest key, major/minor triad estimate and coverage-based confidence remain separate from manual edits. Insufficient evidence yields `N`.
- `import_reference_tracks` uses zero-based logical indexes, the calibrated beat timeline and the same exact GM lookup, undoable Lite merge and v2 receipt checks as direct MIDI import. A nonempty project retains its own maps.
- `export_reference_fact_draft` groups 16 bars per section. Each row contains bar number, 12 independently rounded duration shares from C to B (two hexadecimal digits per share, 255 means 100%), lowest key, chord and confidence percent. A star marks a manual override. Silent bars have zero weights. Project Skill IDs are stable per source. Saving clears mode and pins even for identical content. The complete UTF-8 file including serialized frontmatter must fit 8192 bytes. Oversize drafts fail without replacing the previous file.
