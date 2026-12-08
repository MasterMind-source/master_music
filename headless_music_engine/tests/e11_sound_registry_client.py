#!/usr/bin/env python3
"""Independent black-box verification for E11: multi-format declarative sound registry,
pure-C++ SF2 phdr preset parsing, CRUD + manifest persistence, directory/LV2 scan,
explicit fallback binding, and one-click sound_preview verification."""
from __future__ import annotations

import argparse
import json
import math
import os
import pathlib
import shutil
import struct
import sys
import tempfile
import wave

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "examples"))
from reference_client import EngineClient, ok  # noqa: E402

FORBIDDEN_LEAK_TOKENS = ("/home/", "/usr/", "route_pbd_id", ".headless_", "internal_path")


def assert_no_internal_leaks(payload: object, context: str) -> None:
    text = json.dumps(payload, ensure_ascii=False)
    for token in FORBIDDEN_LEAK_TOKENS:
        assert token not in text, f"internal leak ({token!r}) detected in {context}: {text[:400]}"


def wav_stats(path: pathlib.Path) -> dict[str, float | int]:
    with wave.open(str(path), "rb") as wf:
        sr = wf.getframerate()
        ch = wf.getnchannels()
        sw = wf.getsampwidth()
        frames = wf.getnframes()
        data = wf.readframes(frames)
    assert sr == 48000, f"expected 48000 Hz, got {sr}"
    assert sw == 2, f"expected 16-bit PCM, got sampwidth={sw}"
    total_samples = frames * ch
    samples = struct.unpack(f"<{total_samples}h", data)
    peak = max((abs(s) for s in samples), default=0) / 32768.0
    clipped = sum(1 for s in samples if abs(s) >= 32767)
    rms = math.sqrt(sum((s / 32768.0) ** 2 for s in samples) / max(1, len(samples)))
    return {
        "sample_rate": sr,
        "channels": ch,
        "frames": frames,
        "peak": peak,
        "rms": rms,
        "clipped": clipped,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True)
    args = parser.parse_args()
    binary = pathlib.Path(args.binary).resolve()

    system_sf2 = pathlib.Path("/usr/share/soundfonts/FluidR3_GM.sf2")
    assert system_sf2.is_file(), f"missing host soundfont: {system_sf2}"

    prev_registry = os.environ.get("HME_SOUND_REGISTRY")
    evidence: dict[str, object] = {}

    with tempfile.TemporaryDirectory(prefix="hme-e11-") as tmp:
        work = pathlib.Path(tmp)
        registry_path = work / "registry" / "sounds.json"
        custom_sf2 = work / "third_party" / "custom_band_pack.sf2"
        custom_sf2.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(system_sf2, custom_sf2)

        scan_dir = work / "scan_sources"
        scan_dir.mkdir(parents=True, exist_ok=True)
        sfz_file = scan_dir / "warm_rhodes.sfz"
        sfz_file.write_text("<group>\nlokeys=21 hikey=108\n<region> sample=rhodes_c4.wav\n", encoding="utf-8")

        os.environ["HME_SOUND_REGISTRY"] = str(registry_path)
        try:
            # --- Phase 1: Register custom SF2 without manual presets -> auto phdr parse ---
            client = EngineClient(binary)
            try:
                ok(client, "ping")
                cat_initial = ok(client, "sound_catalog")
                assert_no_internal_leaks(cat_initial, "initial sound_catalog")
                builtin_sf2 = next(r for r in cat_initial["resources"] if r["sound_id"] == "sf2.fluidr3_gm")
                assert builtin_sf2["builtin"] is True
                assert len(builtin_sf2["presets"]) == 28

                reg = ok(
                    client,
                    "sound_register",
                    sound_id="sf2.custom_band",
                    name="Custom Band Pack",
                    format="sf2",
                    path=str(custom_sf2),
                    tags=["custom", "band", "keys"],
                    fallback_sound_id="sf2.fluidr3_gm",
                )
                assert_no_internal_leaks(reg, "sound_register(sf2.custom_band)")
                res = reg["resource"]
                assert res["availability"] == "available"
                assert res["builtin"] is False
                assert len(res["presets"]) > 100, f"expected >100 parsed phdr presets, got {len(res['presets'])}"
                drum_presets = [p for p in res["presets"] if p["bank"] == 128 and p["midi_channel"] == 9]
                assert len(drum_presets) >= 1, "expected bank=128 midi_channel=9 drum preset from phdr"
                melodic_preset = next(p for p in res["presets"] if p["preset_id"] == "sf2.b0.p4")
                assert melodic_preset["midi_channel"] == 0

                # Duplicate register without overwrite must fail with conflict/sound_exists
                dup_resp = client.call(
                    "sound_register",
                    sound_id="sf2.custom_band",
                    format="sf2",
                    path=str(custom_sf2),
                )
                assert dup_resp["status"] == "failed"
                assert dup_resp["error_code"] == "sound_exists"
                assert dup_resp["error_category"] == "conflict"

                # Register temporary custom audio resource to test remove later
                reg_tmp = ok(
                    client,
                    "sound_register",
                    sound_id="audio.temp_fx",
                    name="Temp FX Folder",
                    format="audio",
                    path=str(scan_dir),
                    tags=["fx"],
                )
                assert_no_internal_leaks(reg_tmp, "sound_register(audio.temp_fx)")
                assert reg_tmp["resource"]["availability"] == "available"

                # Start the second writer before the first publishes its next change.
                second = EngineClient(binary)
                try:
                    ok(second, "ping")
                    lock = registry_path.with_suffix(".json.lock")
                    inode = lock.stat().st_ino
                    ok(client, "sound_register", sound_id="audio.writer_a", format="audio", name="First")
                    ok(second, "sound_register", sound_id="audio.writer_b", format="audio")
                    ok(second, "sound_update", sound_id="audio.writer_a", name="Second")
                    ok(client, "sound_update", sound_id="audio.writer_a", category="test")
                    sounds = {r["sound_id"]: r for r in json.loads(registry_path.read_text())["sounds"]}
                    assert sounds["audio.writer_a"]["name"] == "Second"
                    assert sounds["audio.writer_a"]["category"] == "test"
                    assert "audio.writer_b" in sounds and lock.stat().st_ino == inode
                    ok(second, "sound_remove", sound_id="audio.writer_a")
                    ok(client, "sound_remove", sound_id="audio.writer_b")
                    assert "audio.writer_a" not in registry_path.read_text()
                finally:
                    second.close()

                for preset in ({"program": 128}, {"bank": 1e100}, {"midi_channel": "9"}):
                    invalid = client.call("sound_update", sound_id="sf2.custom_band",
                                          presets=[{"preset_id": "invalid", **preset}])
                    assert invalid["error_code"] == "invalid_presets", invalid
                    assert registry_path.is_file()

                # Block the atomic temporary write after the latest manifest has been read.
                before_catalog = ok(client, "sound_catalog")["resources"]
                before_manifest = registry_path.read_bytes()
                blocked_tmp = pathlib.Path(f"{registry_path}.tmp.{client.proc.pid}")
                blocked_tmp.mkdir()
                try:
                    for operation, fields in (
                        ("sound_register", {"sound_id": "audio.failed_write", "format": "audio"}),
                        ("sound_update", {"sound_id": "sf2.custom_band", "name": "Must not publish"}),
                        ("sound_remove", {"sound_id": "audio.temp_fx"}),
                        ("sound_scan", {"dir": str(scan_dir), "scan_lv2": False, "auto_register": True}),
                    ):
                        failure = client.call(operation, **fields)
                        assert failure["error_code"] == "manifest_save_failed", failure
                        assert_no_internal_leaks(failure, operation)
                        assert registry_path.read_bytes() == before_manifest
                        assert ok(client, "sound_catalog")["resources"] == before_catalog
                finally:
                    blocked_tmp.rmdir()

                # A scan that discovers a new resource must report persistence failure.
                saved_manifest = registry_path.read_bytes()
                registry_path.unlink()
                registry_path.mkdir()
                try:
                    failed_scan = client.call("sound_scan", dir=str(scan_dir), scan_lv2=False, auto_register=True)
                    assert failed_scan["error_code"] == "manifest_save_failed", failed_scan
                    assert_no_internal_leaks(failed_scan, "failed scan")
                    current = ok(client, "sound_catalog")["resources"]
                    assert "sfz.scan_warm_rhodes" not in {r["sound_id"] for r in current}
                finally:
                    registry_path.rmdir()
                    registry_path.write_bytes(saved_manifest)

                evidence["sf2_register"] = {
                    "parsed_presets": len(res["presets"]),
                    "drum_presets": len(drum_presets),
                    "manifest_created": registry_path.is_file(),
                }
            finally:
                stderr = client.close()
                assert "SessionHandleRef" not in stderr, f"SessionHandleRef warning: {stderr}"

            # --- Phase 2: Restart EngineClient -> verify manifest persistence + CRUD + builtin guard ---
            client = EngineClient(binary)
            try:
                ok(client, "ping")
                cat_reloaded = ok(client, "sound_catalog")
                assert_no_internal_leaks(cat_reloaded, "reloaded sound_catalog")
                ids = {r["sound_id"]: r for r in cat_reloaded["resources"]}
                assert "sf2.custom_band" in ids
                assert len(ids["sf2.custom_band"]["presets"]) > 100
                assert "audio.temp_fx" in ids
                assert len(ids["sf2.fluidr3_gm"]["presets"]) == 28

                upd = ok(
                    client,
                    "sound_update",
                    sound_id="sf2.custom_band",
                    name="Custom Band Pack v2",
                    tags=["band", "warm", "live"],
                    fallback_sound_id="sf2.fluidr3_gm",
                )
                assert_no_internal_leaks(upd, "sound_update")
                assert upd["resource"]["name"] == "Custom Band Pack v2"
                assert upd["resource"]["tags"] == ["band", "warm", "live"]

                val_one = ok(client, "sound_validate", sound_id="sf2.custom_band")
                assert_no_internal_leaks(val_one, "sound_validate(one)")
                assert val_one["valid"] is True
                assert val_one["availability"] == "available"
                assert val_one["preset_count"] > 100
                assert val_one["fallback_available"] is True

                val_all = ok(client, "sound_validate")
                assert_no_internal_leaks(val_all, "sound_validate(all)")
                assert len(val_all["results"]) >= 6

                # Builtin protection
                rm_builtin = client.call("sound_remove", sound_id="sf2.fluidr3_gm")
                assert rm_builtin["status"] == "failed"
                assert rm_builtin["error_code"] == "builtin_sound_protected"
                assert rm_builtin["error_category"] == "invalid_input"

                upd_builtin = client.call("sound_update", sound_id="sf2.fluidr3_gm", name="Override")
                assert upd_builtin["status"] == "failed"
                assert upd_builtin["error_code"] == "builtin_sound_protected"

                # Remove temporary custom sound
                rm_tmp = ok(client, "sound_remove", sound_id="audio.temp_fx")
                assert_no_internal_leaks(rm_tmp, "sound_remove(audio.temp_fx)")
                assert rm_tmp["removed"] is True

                # --- Phase 3: Multi-format scan (SFZ + LV2) + honest unavailable + explicit fallback ---
                scan = ok(client, "sound_scan", dir=str(scan_dir), scan_lv2=True, auto_register=True)
                assert_no_internal_leaks(scan, "sound_scan")
                assert scan["discovered_count"] >= 2
                sfz_entry = next(r for r in scan["discovered"] if r["sound_id"] == "sfz.scan_warm_rhodes")
                lv2_entries = [r for r in scan["discovered"] if r["format"] == "lv2"]
                assert len(lv2_entries) >= 1, "expected at least one LV2 synth discovered"
                assert sfz_entry["availability"] == "unavailable", f"unexpected sfz availability: {sfz_entry}"
                assert "sfizz" in sfz_entry["reason"].lower()

                ok(
                    client,
                    "sound_update",
                    sound_id="sfz.scan_warm_rhodes",
                    fallback_sound_id="sf2.fluidr3_gm",
                )
                val_sfz = ok(client, "sound_validate", sound_id="sfz.scan_warm_rhodes")
                assert_no_internal_leaks(val_sfz, "sound_validate(sfz)")
                assert val_sfz["valid"] is False
                assert val_sfz["availability"] == "unavailable"
                assert val_sfz["fallback_available"] is True

                # --- Phase 4: One-click sound_preview (melodic SF2, Ch10 drum SF2, LV2, fallback SFZ) ---
                p_mel = ok(
                    client,
                    "sound_preview",
                    sound_id="sf2.custom_band",
                    preset_id="sf2.b0.p4",
                    path=str(work / "preview_custom_ep.wav"),
                    duration_seconds=1.5,
                )
                assert_no_internal_leaks(p_mel, "sound_preview(sf2.custom_band melodic)")
                assert p_mel["sample_rate"] == 48000
                assert p_mel["non_silent"] is True
                assert p_mel["clipped"] == 0
                assert p_mel["fallback_used"] is False
                assert (work / "preview_custom_ep.wav").is_file()

                drum_pid = drum_presets[0]["preset_id"]
                p_drum = ok(
                    client,
                    "sound_preview",
                    sound_id="sf2.custom_band",
                    preset_id=drum_pid,
                    path=str(work / "preview_custom_drums.wav"),
                    duration_seconds=1.5,
                )
                assert_no_internal_leaks(p_drum, "sound_preview(sf2.custom_band drums)")
                assert p_drum["binding"]["midi_channel"] == 9
                assert p_drum["non_silent"] is True
                assert p_drum["clipped"] == 0

                p_lv2 = ok(
                    client,
                    "sound_preview",
                    sound_id="lv2.reasonablesynth",
                    path=str(work / "preview_lv2.wav"),
                    duration_seconds=1.5,
                )
                assert_no_internal_leaks(p_lv2, "sound_preview(lv2.reasonablesynth)")
                assert p_lv2["non_silent"] is True
                assert p_lv2["clipped"] == 0

                p_fb = ok(
                    client,
                    "sound_preview",
                    sound_id="sfz.scan_warm_rhodes",
                    allow_fallback=True,
                    path=str(work / "preview_sfz_fallback.wav"),
                    duration_seconds=1.5,
                )
                assert_no_internal_leaks(p_fb, "sound_preview(sfz fallback)")
                assert p_fb["fallback_used"] is True
                assert p_fb["requested_sound_id"] == "sfz.scan_warm_rhodes"
                assert p_fb["sound_id"] == "sf2.fluidr3_gm"
                assert p_fb["non_silent"] is True

                # --- Phase 5: Fallback bind + custom SF2 full lifecycle (create -> save -> close -> open -> export) ---
                proj = work / "e11_lifecycle_project"
                ok(client, "create", path=str(proj))
                ok(client, "timeline_set", bpm=120, numerator=4, denominator=4)

                # sound_preview while session open must reject cleanly without clobbering session
                busy_preview = client.call(
                    "sound_preview",
                    sound_id="sf2.custom_band",
                    path=str(work / "should_not_run.wav"),
                )
                assert busy_preview["status"] == "rejected"
                assert busy_preview["error_code"] == "SESSION_ALREADY_OPEN"

                trk_fb = ok(client, "track_create", kind="midi", name="Fallback Track")["track_id"]
                strict_sfz = client.call("sound_bind", track_id=trk_fb, sound_id="sfz.scan_warm_rhodes")
                assert strict_sfz["status"] == "failed"
                assert strict_sfz["error_code"] == "sound_missing"

                bound_fb = ok(
                    client,
                    "sound_bind",
                    track_id=trk_fb,
                    sound_id="sfz.scan_warm_rhodes",
                    allow_fallback=True,
                )
                assert_no_internal_leaks(bound_fb, "sound_bind(allow_fallback=true)")
                assert bound_fb["fallback_used"] is True
                assert bound_fb["requested_sound_id"] == "sfz.scan_warm_rhodes"
                assert bound_fb["sound_id"] == "sf2.fluidr3_gm"
                assert bound_fb["binding"]["sound_id"] == "sf2.fluidr3_gm"

                trk_custom = ok(client, "track_create", kind="midi", name="Custom SF2 Lead")["track_id"]
                bound_custom = ok(
                    client,
                    "sound_bind",
                    track_id=trk_custom,
                    sound_id="sf2.custom_band",
                    preset_id="sf2.b0.p0",
                )
                assert_no_internal_leaks(bound_custom, "sound_bind(sf2.custom_band)")
                assert bound_custom["fallback_used"] is False
                ok(
                    client,
                    "midi_edit",
                    track_id=trk_custom,
                    notes=[
                        {"pitch": 60, "start": 0.0, "length": 1.0, "velocity": 100},
                        {"pitch": 64, "start": 1.0, "length": 1.0, "velocity": 96},
                        {"pitch": 67, "start": 2.0, "length": 1.0, "velocity": 98},
                        {"pitch": 72, "start": 3.0, "length": 1.0, "velocity": 104},
                    ],
                )
                # E12: Direct cold-start single-track export_stem right after sound_preview + create (no prior export_wav!)
                cold_stem = work / "e12_cold_start_stem.wav"
                ok(client, "export_stem", track_id=trk_custom, path=str(cold_stem), start_samples=0, end_samples=144000)
                cold_stats = wav_stats(cold_stem)
                assert cold_stats["rms"] > 0.002 and cold_stats["peak"] > 0.01, f"cold-start stem was silent: {cold_stats}"

                ok(client, "sound_register", sound_id="lv2.invalid_preset", format="lv2",
                   plugin_uri="https://community.ardour.org/node/7596",
                   presets=[{"preset_id": "native.missing", "label": "No Such Factory Preset"}])
                rejected = client.call("sound_bind", track_id=trk_custom, sound_id="lv2.invalid_preset",
                                       preset_id="native.missing")
                assert rejected["error_code"] == "preset_id_invalid", rejected
                assert ok(client, "sound_binding_get", track_id=trk_custom)["binding"]["sound_id"] == "sf2.custom_band"
                ok(client, "sound_remove", sound_id="lv2.invalid_preset")

                # E12: track_delete cleans up sound_bindings_
                trk_del = ok(client, "track_create", kind="midi", name="ToDelete")["track_id"]
                ok(client, "sound_bind", track_id=trk_del, sound_id="sf2.fluidr3_gm", preset_id="gm.piano")
                ok(client, "track_delete", track_id=trk_del)
                del_get = client.call("sound_binding_get", track_id=trk_del)
                assert del_get["status"] == "failed" and del_get["error_code"] == "sound_not_bound"
                assert del_get.get("request_id", "").startswith("reference-")

                ok(client, "save")
                ok(client, "close")

                # E12: Deep directory scan obeys depth bound (<=6) and request_id echo + discover version
                ping_raw = client.call("ping")
                assert ping_raw.get("request_id", "").startswith("reference-")
                disc = ok(client, "discover")
                assert disc["engine_version"] == "headless-music-engine-v2.2"
                deep_dir = work / "deep_scan"
                deep_leaf = deep_dir / "d1" / "d2" / "d3" / "d4" / "d5" / "d6" / "d7" / "d8"
                deep_leaf.mkdir(parents=True, exist_ok=True)
                (deep_leaf / "too_deep.sfz").write_text("<region> sample=x.wav\n", encoding="utf-8")
                deep_scan = ok(client, "sound_scan", dir=str(deep_dir), scan_lv2=False, auto_register=False)
                assert deep_scan["discovered_count"] == 0, f"depth bound violated: {deep_scan}"

                # Reopen in same process and export WAV
                ok(client, "open", path=str(proj))
                insp = ok(client, "inspect")
                assert_no_internal_leaks(insp, "reopened inspect")
                restored_trk = next(t for t in insp["tracks"] if t["track_id"] == trk_custom)
                assert restored_trk["sound_binding"]["sound_id"] == "sf2.custom_band"
                assert restored_trk["sound_binding"]["preset_id"] == "sf2.b0.p0"

                out_wav = work / "e11_custom_sf2_render.wav"
                ok(client, "export_wav", path=str(out_wav), start_samples=0, end_samples=144000)
                stats = wav_stats(out_wav)
                assert stats["rms"] > 0.002 and stats["peak"] > 0.01, f"unexpected silent render: {stats}"
                assert stats["clipped"] == 0
                ok(client, "close")

                evidence["crud_and_scan"] = {
                    "discovered_count": scan["discovered_count"],
                    "lv2_discovered": len(lv2_entries),
                    "sfz_availability": sfz_entry["availability"],
                    "fallback_used": bound_fb["fallback_used"],
                }
                evidence["previews"] = {
                    "custom_sf2_ep_rms": round(p_mel["rms"], 5),
                    "custom_sf2_drums_rms": round(p_drum["rms"], 5),
                    "lv2_synth_rms": round(p_lv2["rms"], 5),
                    "sfz_fallback_rms": round(p_fb["rms"], 5),
                }
                evidence["lifecycle_render"] = {
                    "sample_rate": stats["sample_rate"],
                    "rms": round(stats["rms"], 5),
                    "peak": round(stats["peak"], 5),
                    "clipped": stats["clipped"],
                }
            finally:
                stderr = client.close()
                assert "SessionHandleRef" not in stderr, f"SessionHandleRef warning: {stderr}"

            # --- Phase 6: Final restart verifies remove persisted ---
            client = EngineClient(binary)
            try:
                cat_final = ok(client, "sound_catalog")
                assert_no_internal_leaks(cat_final, "final sound_catalog")
                final_ids = {r["sound_id"] for r in cat_final["resources"]}
                assert "sf2.custom_band" in final_ids
                assert "sfz.scan_warm_rhodes" in final_ids
                assert "audio.temp_fx" not in final_ids
            finally:
                stderr = client.close()
                assert "SessionHandleRef" not in stderr, f"SessionHandleRef warning: {stderr}"

        finally:
            if prev_registry is None:
                os.environ.pop("HME_SOUND_REGISTRY", None)
            else:
                os.environ["HME_SOUND_REGISTRY"] = prev_registry

    print("E11_SOUND_REGISTRY=PASS")
    print(json.dumps(evidence, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
