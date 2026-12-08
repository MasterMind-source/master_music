# J1 三层多乐器+鼓组+CC表情联调实测报告

J1_STATUS=HUMAN_REVIEW
PROFILE={"provider_id":"ww","model_id":"gpt-6.1-sol","base_url":"https://www.aiwanwu.cc/v1"}
NO_R02_HARDCODED_NORMALIZATION=PASS

## Round 1 (4-Track Multi-Instrument Band -> j1_v1.wav)

ROUND1_VERDICT=VERIFIED
ROUND1_WALL_CLOCK_MS=232291
ROUND1_TOOL_CALL_COUNT=25
ROUND1_MODEL_TOOL_CALLS=["music_discover","music_sound_catalog","music_create_project","music_batch","music_batch","music_set_timeline","music_create_track","music_create_track","music_create_track","music_create_track","music_bind_sound","music_bind_sound","music_bind_sound","music_bind_sound","music_midi_edit","music_midi_edit","music_midi_edit","music_midi_edit","music_batch","music_mix_update","music_mix_update","music_mix_update","music_mix_update","music_save_verify","music_export_artifact"]
ROUND1_INPUT_TOKENS=358385
ROUND1_OUTPUT_TOKENS=5842
ROUND1_TRACK_COUNT=4
ROUND1_DISTINCT_PRESETS=["gm.drums_standard","gm.electric_bass_finger","gm.electric_piano","gm.flute"]
ROUND1_HAS_DRUM_CH10=true
ROUND1_TOTAL_NOTES=193
ROUND1_TOTAL_CC=40
ROUND1_SUMMARY={"revision":19,"dirty":false,"timeline":{"bpm":108,"numerator":4,"denominator":4,"musical_time":"beats (quarter-note ticks, PPQN=1920)","audio_time":"samples at session sample rate","sample_rate":48000},"tracks":[{"name":"Drums","kind":"midi","note_count":104,"cc_count":0,"mix":{"gain_db":-9,"gain_linear":0.354813,"pan":0,"mute":false,"solo":false,"volume_db":-9},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.drums_standard","midi_channel":9,"availability":"available"}},{"name":"Electric Bass","kind":"midi","note_count":32,"cc_count":0,"mix":{"gain_db":-7,"gain_linear":0.446684,"pan":0,"mute":false,"solo":false,"volume_db":-7},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.electric_bass_finger","midi_channel":0,"availability":"available"}},{"name":"Electric Piano","kind":"midi","note_count":24,"cc_count":16,"mix":{"gain_db":-12,"gain_linear":0.251189,"pan":-0.25,"mute":false,"solo":false,"volume_db":-12},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.electric_piano","midi_channel":0,"availability":"available"}},{"name":"Flute Lead","kind":"midi","note_count":33,"cc_count":24,"mix":{"gain_db":-8,"gain_linear":0.398107,"pan":0.2,"mute":false,"solo":false,"volume_db":-8},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.flute","midi_channel":0,"availability":"available"}}]}
ROUND1_WAV={"sample_rate":48000,"frames":853333,"duration_seconds":17.777770833333335,"non_silent":true,"rms":0.043948417652288255,"peak":0.2613525390625,"clipped":0,"sha256":"3bd2951ca3a8be2992811554beeb8b6fb66768e00cfc19a0b082d77524bbd898"}

## Round 2 (Protected Local Revision + Real CC Expression Diff -> j1_v2.wav)

ROUND2_VERDICT=VERIFIED
ROUND2_WALL_CLOCK_MS=50124
ROUND2_TOOL_CALL_COUNT=4
ROUND2_MODEL_TOOL_CALLS=["music_session_summary","music_midi_range_replace","music_save_verify","music_export_artifact"]
ROUND2_INPUT_TOKENS=142162
ROUND2_OUTPUT_TOKENS=1154
ROUND2_TRACK_COUNT=4
ROUND2_TOTAL_NOTES=196
ROUND2_TOTAL_CC=45
ROUND2_SUMMARY={"revision":21,"dirty":false,"timeline":{"bpm":108,"numerator":4,"denominator":4,"musical_time":"beats (quarter-note ticks, PPQN=1920)","audio_time":"samples at session sample rate","sample_rate":48000},"tracks":[{"name":"Drums","kind":"midi","note_count":104,"cc_count":0,"mix":{"gain_db":-9,"gain_linear":0.354813,"pan":0,"mute":false,"solo":false,"volume_db":-9},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.drums_standard","midi_channel":9,"availability":"available"}},{"name":"Electric Bass","kind":"midi","note_count":32,"cc_count":0,"mix":{"gain_db":-7,"gain_linear":0.446684,"pan":0,"mute":false,"solo":false,"volume_db":-7},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.electric_bass_finger","midi_channel":0,"availability":"available"}},{"name":"Electric Piano","kind":"midi","note_count":24,"cc_count":16,"mix":{"gain_db":-12,"gain_linear":0.251189,"pan":-0.25,"mute":false,"solo":false,"volume_db":-12},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.electric_piano","midi_channel":0,"availability":"available"}},{"name":"Flute Lead","kind":"midi","note_count":36,"cc_count":29,"mix":{"gain_db":-8,"gain_linear":0.398107,"pan":0.2,"mute":false,"solo":false,"volume_db":-8},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.flute","midi_channel":0,"availability":"available"}}]}
ROUND2_PROTECTION_DIFF=[{"kind":"notes","passed":true,"details":"non-target tracks and out-of-range notes preserved","target":"trk-b6edacdda6cddfac"},{"kind":"expression","passed":true,"details":"non-target tracks and out-of-range CC expression events preserved","target":"trk-b6edacdda6cddfac"},{"kind":"sound","passed":true,"details":"sound bindings preserved"},{"kind":"mix","passed":true,"details":"mix state preserved"},{"kind":"timeline","passed":true,"details":"timeline preserved"},{"kind":"artifact","passed":true,"details":"historical artifacts remain addressable"},{"kind":"project_meta","passed":true,"details":"project metadata preserved"}]
ROUND2_WAV={"sample_rate":48000,"frames":853333,"duration_seconds":17.777770833333335,"non_silent":true,"rms":0.05015293249111497,"peak":0.26776123046875,"clipped":0,"sha256":"f9db776a0f00c4fea66df59309ae16beb22a9df02591699a0822277123f85293"}

## Safety

HOST_PI_ZERO_TOUCH=PASS
REFERENCE_PI_WRITABLE_FILES=0
NO_RESIDUAL_PROCESSES=PASS（本轮 J1 自身子进程 0 残留；运行检查时发现的一例早先 17:09 遗留孤儿进程 PID 3388334 已 `SIGKILL` 清理并复核归零）
SECRETS_REDACTED_VERIFIED=PASS
NEXT_STAGE=HUMAN_REVIEW