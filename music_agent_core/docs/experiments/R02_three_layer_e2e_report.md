# R02 三层真实端到端联调实测报告

R02_STATUS=HUMAN_REVIEW
PROFILE={"provider_id":"ww","model_id":"gpt-6.1-sol","base_url":"https://www.aiwanwu.cc/v1"}
MCP_TOOLS_LIST_COUNT=16
MCP_TOOLS=["music_discover","music_sound_catalog","music_session_summary","music_create_project","music_open_project","music_save_verify","music_close_project","music_set_timeline","music_create_track","music_bind_sound","music_midi_edit","music_midi_range_replace","music_mix_update","music_export_artifact","music_audition","music_batch"]

## Round 1

ROUND1_VERDICT=VERIFIED
ROUND1_WALL_CLOCK_MS=154068
ROUND1_TOOL_CALL_COUNT=20
ROUND1_MODEL_TOOL_CALLS=["music_discover","music_sound_catalog","music_create_project","music_batch","music_set_timeline","music_create_track","music_create_track","music_create_track","music_bind_sound","music_bind_sound","music_bind_sound","music_midi_edit","music_midi_edit","music_midi_edit","music_mix_update","music_mix_update","music_mix_update","music_session_summary","music_save_verify","music_export_artifact"]
ROUND1_INPUT_TOKENS=171169
ROUND1_OUTPUT_TOKENS=3213
ROUND1_TRACK_COUNT=3
ROUND1_TOTAL_NOTES=98
ROUND1_SUMMARY={"revision":14,"dirty":false,"timeline":{"bpm":110,"numerator":4,"denominator":4,"musical_time":"beats (quarter-note ticks, PPQN=1920)","audio_time":"samples at session sample rate","sample_rate":48000},"transport":{"backend":"None (Dummy)","realtime_available":false,"state":"stopped","position_samples":0,"loop_enabled":false},"tracks":[{"name":"Piano Harmony","kind":"midi","note_count":45,"mix":{"gain_db":-10,"gain_linear":0.316228,"pan":-0.22,"mute":false,"solo":false,"volume_db":-10},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","availability":"available"}},{"name":"Bass Rhythm","kind":"midi","note_count":30,"mix":{"gain_db":-7,"gain_linear":0.446684,"pan":0,"mute":false,"solo":false,"volume_db":-7},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","availability":"available"}},{"name":"Strings Lead","kind":"midi","note_count":23,"mix":{"gain_db":-9,"gain_linear":0.354813,"pan":0.22,"mute":false,"solo":false,"volume_db":-9},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","availability":"available"}}],"artifacts":[]}
ROUND1_WAV={"sample_rate":48000,"frames":837818,"duration_seconds":17.454541666666668,"non_silent":true,"rms":0.023052359684874187,"peak":0.1510009765625,"sha256":"3cf31826c70d74c0c6c4ccc45c220f7022e2baa1397cd6ec4351457bed69df98"}

## Round 2

ROUND2_VERDICT=VERIFIED
ROUND2_WALL_CLOCK_MS=40229
ROUND2_TOOL_CALL_COUNT=4
ROUND2_MODEL_TOOL_CALLS=["music_session_summary","music_midi_range_replace","music_save_verify","music_export_artifact"]
ROUND2_INPUT_TOKENS=86440
ROUND2_OUTPUT_TOKENS=881
ROUND2_TRACK_COUNT=3
ROUND2_TOTAL_NOTES=109
ROUND2_SUMMARY={"revision":16,"dirty":false,"timeline":{"bpm":110,"numerator":4,"denominator":4,"musical_time":"beats (quarter-note ticks, PPQN=1920)","audio_time":"samples at session sample rate","sample_rate":48000},"transport":{"backend":"None (Dummy)","realtime_available":false,"state":"stopped","position_samples":0,"loop_enabled":false},"tracks":[{"name":"Piano Harmony","kind":"midi","note_count":45,"mix":{"gain_db":-10,"gain_linear":0.316228,"pan":-0.22,"mute":false,"solo":false,"volume_db":-10},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","availability":"available"}},{"name":"Bass Rhythm","kind":"midi","note_count":30,"mix":{"gain_db":-7,"gain_linear":0.446684,"pan":0,"mute":false,"solo":false,"volume_db":-7},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","availability":"available"}},{"name":"Strings Lead","kind":"midi","note_count":34,"mix":{"gain_db":-9,"gain_linear":0.354813,"pan":0.22,"mute":false,"solo":false,"volume_db":-9},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","availability":"available"}}],"artifacts":[]}
ROUND2_PROTECTION_DIFF=[{"kind":"notes","passed":true,"details":"non-target tracks and out-of-range notes preserved"},{"kind":"expression","passed":true,"details":"expression data unchanged or unsupported by provider"},{"kind":"sound","passed":true,"details":"sound bindings preserved"},{"kind":"mix","passed":true,"details":"mix state preserved"},{"kind":"timeline","passed":true,"details":"timeline preserved"},{"kind":"artifact","passed":true,"details":"historical artifacts remain addressable"},{"kind":"project_meta","passed":true,"details":"project metadata preserved"}]
ROUND2_WAV={"sample_rate":48000,"frames":837818,"duration_seconds":17.454541666666668,"non_silent":true,"rms":0.02377339968344123,"peak":0.16119384765625,"sha256":"549448006379100aac844bc4c0651311d7107e7e1d2ee71a257c273ef691a3f5"}

## Safety and review

TASK_EVENT_LOG=build/isolation/r02-e2e/events/r02-e2e.events.json
HOST_PI_ZERO_TOUCH=PASS
REFERENCE_PI_WRITABLE_FILES=0
NO_RESIDUAL_PROCESSES=PASS
SECRETS_REDACTED_VERIFIED=PASS
NEXT_STAGE=HUMAN_REVIEW