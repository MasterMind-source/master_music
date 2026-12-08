#!/usr/bin/env python3
"""Independent black-box verification for E09: 28 GM presets, Channel 10 drums, and MIDI CC."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import pathlib
import struct
import sys
import tempfile
import wave

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "examples"))
from reference_client import EngineClient, ok  # noqa: E402


def wav_stats(path: pathlib.Path, *, window_s: tuple[float, float] | None = None) -> dict[str, float | int | str]:
    raw = path.read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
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
    if window_s is not None:
        s0 = max(0, int(window_s[0] * sr) * ch)
        s1 = min(total_samples, int(window_s[1] * sr) * ch)
        view = samples[s0:s1]
    else:
        view = samples
    peak = max((abs(s) for s in view), default=0) / 32768.0
    clipped = sum(1 for s in view if abs(s) >= 32767)
    rms = math.sqrt(sum((s / 32768.0) ** 2 for s in view) / max(1, len(view)))
    return {
        "sample_rate": sr,
        "channels": ch,
        "frames": frames,
        "duration_s": frames / sr,
        "rms": rms,
        "peak": peak,
        "clipped": clipped,
        "sha256": sha,
    }


def render_single_preset(binary: pathlib.Path, work: pathlib.Path, preset_id: str, notes: list[dict], *, cc: list[dict] | None = None, end_samples: int = 192000) -> dict:
    work.mkdir(parents=True, exist_ok=True)
    client = EngineClient(binary)
    try:
        ok(client, "ping")
        proj = work / f"proj_{preset_id.replace('.', '_')}"
        ok(client, "create", path=str(proj))
        ok(client, "timeline_set", bpm=120, numerator=4, denominator=4)
        trk = ok(client, "track_create", kind="midi", name=preset_id)["track_id"]
        # Bind BEFORE midi_edit to prove deferred PatchChange applies cleanly.
        bind = ok(client, "sound_bind", track_id=trk, sound_id="sf2.fluidr3_gm", preset_id=preset_id)
        payload = {"track_id": trk, "notes": notes}
        if cc:
            payload["cc"] = cc
        ok(client, "midi_edit", **payload)
        ok(client, "save")
        out_wav = work / f"out_{preset_id.replace('.', '_')}.wav"
        ok(client, "export_wav", path=str(out_wav), start_samples=0, end_samples=end_samples)
        stats = wav_stats(out_wav)
        stats["tail_rms"] = wav_stats(out_wav, window_s=(1.0, 2.5))["rms"]
        stats["midi_channel"] = bind["binding"]["midi_channel"]
        ok(client, "close")
        return stats
    finally:
        stderr = client.close()
        assert "SessionHandleRef" not in stderr, f"SessionHandleRef warning: {stderr}"


def build_band_demo(binary: pathlib.Path, work: pathlib.Path, demo_wav: pathlib.Path) -> dict:
    client = EngineClient(binary)
    try:
        ok(client, "ping")
        proj = work / "e09_band_project"
        ok(client, "create", path=str(proj))
        bpm = 108.0
        ok(client, "timeline_set", bpm=bpm, numerator=4, denominator=4)

        t_drums = ok(client, "track_create", kind="midi", name="Standard Drums")["track_id"]
        t_bass = ok(client, "track_create", kind="midi", name="Electric Bass")["track_id"]
        t_ep = ok(client, "track_create", kind="midi", name="Electric Piano")["track_id"]
        t_flute = ok(client, "track_create", kind="midi", name="Flute Lead")["track_id"]

        ok(client, "sound_bind", track_id=t_drums, sound_id="sf2.fluidr3_gm", preset_id="gm.drums_standard")
        ok(client, "sound_bind", track_id=t_bass, sound_id="sf2.fluidr3_gm", preset_id="gm.electric_bass_finger")
        ok(client, "sound_bind", track_id=t_ep, sound_id="sf2.fluidr3_gm", preset_id="gm.electric_piano")
        ok(client, "sound_bind", track_id=t_flute, sound_id="sf2.fluidr3_gm", preset_id="gm.flute")

        # 8 bars (32 beats): C - G - Am - F (x2)
        drum_notes = []
        for bar in range(8):
            b = bar * 4.0
            if bar in (0, 4):
                drum_notes.append({"pitch": 49, "start": b, "length": 0.5, "velocity": 95})  # Crash
            for step in range(8):
                hh_pitch = 46 if step == 7 and bar % 2 == 1 else 42
                drum_notes.append({"pitch": hh_pitch, "start": b + step * 0.5, "length": 0.25, "velocity": 72 if step % 2 == 0 else 58})
            for kick_off in (0.0, 2.5):
                drum_notes.append({"pitch": 36, "start": b + kick_off, "length": 0.4, "velocity": 106})
            for snare_off in (1.0, 3.0):
                drum_notes.append({"pitch": 38, "start": b + snare_off, "length": 0.4, "velocity": 96})
            if bar == 7:
                drum_notes.extend([
                    {"pitch": 48, "start": b + 3.25, "length": 0.2, "velocity": 88},
                    {"pitch": 45, "start": b + 3.50, "length": 0.2, "velocity": 92},
                    {"pitch": 43, "start": b + 3.75, "length": 0.2, "velocity": 96},
                ])
        ok(client, "midi_edit", track_id=t_drums, notes=drum_notes)

        chords = [
            (48, [60, 64, 67, 71]),  # Cmaj7
            (43, [59, 62, 67, 71]),  # G
            (45, [60, 64, 69, 72]),  # Am7
            (41, [57, 60, 65, 69]),  # Fmaj7
        ] * 2
        bass_notes = []
        ep_notes = []
        ep_cc = []
        for bar, (root, voicing) in enumerate(chords):
            b = bar * 4.0
            bass_notes.extend([
                {"pitch": root, "start": b + 0.0, "length": 1.4, "velocity": 96},
                {"pitch": root, "start": b + 1.5, "length": 0.9, "velocity": 86},
                {"pitch": root + 7, "start": b + 2.5, "length": 0.9, "velocity": 90},
                {"pitch": root + 5, "start": b + 3.5, "length": 0.45, "velocity": 84},
            ])
            ep_cc.append({"controller": 64, "beat": b + 0.0, "value": 127})
            ep_cc.append({"controller": 64, "beat": b + 3.85, "value": 0})
            for idx, p in enumerate(voicing):
                ep_notes.append({"pitch": p, "start": b + 0.0 + idx * 0.03, "length": 1.8, "velocity": 76})
                ep_notes.append({"pitch": p, "start": b + 2.0 + idx * 0.03, "length": 1.5, "velocity": 68})
        ok(client, "midi_edit", track_id=t_bass, notes=bass_notes)
        ok(client, "midi_edit", track_id=t_ep, notes=ep_notes, cc=ep_cc)

        melody = [
            (72, 0.0, 1.0, 90), (74, 1.0, 0.5, 86), (76, 1.5, 1.5, 94), (79, 3.0, 1.0, 92),
            (76, 4.0, 1.5, 90), (74, 5.5, 0.5, 84), (71, 6.0, 2.0, 88),
            (72, 8.0, 1.0, 92), (76, 9.0, 1.0, 95), (79, 10.0, 1.5, 98), (76, 11.5, 0.5, 86),
            (77, 12.0, 1.5, 94), (76, 13.5, 0.5, 86), (74, 14.0, 1.0, 88), (72, 15.0, 1.0, 84),
            # Bars 5-8 higher expressive phrase
            (79, 16.0, 1.0, 98), (81, 17.0, 0.5, 94), (83, 17.5, 1.5, 102), (84, 19.0, 1.0, 104),
            (83, 20.0, 1.0, 96), (79, 21.0, 1.0, 94), (76, 22.0, 2.0, 92),
            (81, 24.0, 1.0, 100), (79, 25.0, 0.5, 92), (76, 25.5, 1.5, 96), (74, 27.0, 1.0, 90),
            (76, 28.0, 1.5, 96), (74, 29.5, 0.5, 88), (72, 30.0, 2.0, 92),
        ]
        flute_notes = [{"pitch": p, "start": s, "length": l, "velocity": v} for p, s, l, v in melody]
        flute_cc = [
            {"controller": 11, "beat": 0.0, "value": 95},
            {"controller": 11, "beat": 16.0, "value": 120},
            {"controller": 1, "beat": 16.0, "value": 36},
            {"controller": 1, "beat": 30.0, "value": 18},
        ]
        ok(client, "midi_edit", track_id=t_flute, notes=flute_notes, cc=flute_cc)

        ok(client, "mix_set", track_id=t_drums, gain_db=-4.5, pan=0.0)
        ok(client, "mix_set", track_id=t_bass, gain_db=-5.0, pan=0.0)
        ok(client, "mix_set", track_id=t_ep, gain_db=-7.5, pan=-0.25)
        ok(client, "mix_set", track_id=t_flute, gain_db=-5.5, pan=0.22)
        ok(client, "effect_attach", track_id=t_ep, effect_id="reverb")
        ok(client, "effect_attach", track_id=t_flute, effect_id="reverb")

        ok(client, "save")
        demo_wav.parent.mkdir(parents=True, exist_ok=True)
        end_samples = int(round((32.0 * 60.0 / bpm + 0.75) * 48000))
        ok(client, "export_wav", path=str(demo_wav), start_samples=0, end_samples=end_samples)
        stats = wav_stats(demo_wav)
        assert stats["rms"] > 0.005 and stats["peak"] > 0.05 and stats["clipped"] == 0, f"bad band demo stats: {stats}"
        ok(client, "close")
        return stats
    finally:
        stderr = client.close()
        assert "SessionHandleRef" not in stderr, f"SessionHandleRef warning: {stderr}"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True)
    parser.add_argument("--demo-out", default=str(ROOT / "build" / "e09_demo" / "e09_band_mix.wav"))
    args = parser.parse_args()
    binary = pathlib.Path(args.binary).resolve()
    demo_wav = pathlib.Path(args.demo_out).resolve()

    with tempfile.TemporaryDirectory(prefix="hme-e09-") as tmp:
        work = pathlib.Path(tmp)

        # 1. Sound catalog check
        client = EngineClient(binary)
        try:
            ok(client, "ping")
            catalog = ok(client, "sound_catalog")
            raw_cat = json.dumps(catalog)
            assert "/usr/" not in raw_cat and "/home/" not in raw_cat, "host path leaked in sound_catalog"
            resources = catalog.get("resources", catalog if isinstance(catalog, list) else [])
            sf2 = next(r for r in resources if r["sound_id"] == "sf2.fluidr3_gm")
            assert sf2["availability"] == "available"
            presets = sf2["presets"]
            preset_ids = {p["preset_id"]: p for p in presets}
            assert len(presets) >= 24, f"expected >=24 presets, got {len(presets)}"
            for required in ("gm.piano", "gm.electric_piano", "gm.electric_bass_finger", "gm.string_ensemble", "gm.flute", "gm.drums_standard", "gm.drums_room", "gm.drums_electronic", "gm.acoustic_bass", "gm.synth_drum"):
                assert required in preset_ids, f"missing preset {required}"
            assert preset_ids["gm.drums_standard"]["midi_channel"] == 9
            assert preset_ids["gm.drums_standard"]["bank"] == 128
            assert preset_ids["gm.drums_standard"]["category"] == "drums"

            # 4. CC range replace, reopen persistence, and invalid CC rejection
            proj = work / "cc_and_reopen"
            ok(client, "create", path=str(proj))
            ok(client, "timeline_set", bpm=120, numerator=4, denominator=4)
            trk = ok(client, "track_create", kind="midi", name="CC Track")["track_id"]
            ok(client, "sound_bind", track_id=trk, sound_id="sf2.fluidr3_gm", preset_id="gm.drums_standard")
            ok(
                client,
                "midi_edit",
                track_id=trk,
                notes=[{"pitch": 36, "start": 0.0, "length": 0.5, "velocity": 100}, {"pitch": 38, "start": 5.0, "length": 0.5, "velocity": 96}],
                cc=[
                    {"controller": 64, "beat": 0.0, "value": 127},
                    {"controller": 11, "beat": 2.0, "value": 90},
                    {"controller": 11, "beat": 5.0, "value": 40},
                    {"controller": 64, "beat": 8.0, "value": 0},
                ],
            )
            # Verify notes defaulted to channel 9 (MIDI Channel 10)
            insp0 = ok(client, "inspect")
            trk_obj = next(t for t in insp0["tracks"] if t["track_id"] == trk)
            assert all(n["channel"] == 9 for n in trk_obj["notes"]), f"expected ch 9 notes: {trk_obj['notes']}"
            assert all(c["channel"] == 9 for c in trk_obj["cc"]), f"expected ch 9 cc: {trk_obj['cc']}"

            # Replace [4, 8) half-open: beat 5.0 removed, 0.0 / 2.0 / 8.0 preserved, 4.5 added
            ok(
                client,
                "midi_range_replace",
                track_id=trk,
                start=4.0,
                end=8.0,
                notes=[{"pitch": 42, "start": 4.5, "length": 0.5, "velocity": 88}],
                cc=[{"controller": 11, "beat": 4.5, "value": 110}],
            )
            q1 = ok(client, "midi_query", track_id=trk)
            cc_pairs = sorted((c["controller"], round(c["beat"], 3), c["value"]) for c in q1["cc"])
            assert cc_pairs == [(11, 2.0, 90), (11, 4.5, 110), (64, 0.0, 127), (64, 8.0, 0)], f"unexpected cc after range replace: {cc_pairs}"

            # Invalid CC rejection
            for bad in (
                {"controller": 128, "beat": 0.0, "value": 64},
                {"controller": 64, "beat": 0.0, "value": -1},
                {"controller": 64, "beat": -0.5, "value": 64},
            ):
                resp = client.call("midi_edit", track_id=trk, cc=[bad])
                assert resp["status"] == "failed" and resp["error_category"] == "invalid_input", f"expected invalid_input for {bad}: {resp}"
            bad_out = client.call("midi_range_replace", track_id=trk, start=4.0, end=8.0, notes=[], cc=[{"controller": 11, "beat": 8.0, "value": 100}])
            assert bad_out["status"] == "failed" and bad_out["error_category"] == "invalid_input", f"expected invalid_input for out-of-range CC: {bad_out}"

            # Save -> close -> open persistence
            ok(client, "save")
            ok(client, "close")
            ok(client, "open", path=str(proj))
            summary = ok(client, "session_summary")
            st = next(t for t in summary["tracks"] if t["track_id"] == trk)
            assert st["sound_binding"]["preset_id"] == "gm.drums_standard"
            assert st["sound_binding"]["midi_channel"] == 9
            assert st["cc_count"] == 4, f"expected cc_count=4 after reopen, got {st}"
            q2 = ok(client, "midi_query", track_id=trk)
            cc_pairs_reopen = sorted((c["controller"], round(c["beat"], 3), c["value"]) for c in q2["cc"])
            assert cc_pairs_reopen == cc_pairs, f"CC lost on reopen: {cc_pairs_reopen} vs {cc_pairs}"
            ok(client, "close")
        finally:
            stderr = client.close()
            assert "SessionHandleRef" not in stderr, f"SessionHandleRef warning: {stderr}"

        # 2. Four-preset real acoustic differentiation
        melodic_phrase = [
            {"pitch": 48, "start": 0.0, "length": 1.0, "velocity": 100},
            {"pitch": 55, "start": 1.0, "length": 1.0, "velocity": 100},
            {"pitch": 60, "start": 2.0, "length": 1.5, "velocity": 100},
        ]
        drum_phrase = [
            {"pitch": 36, "start": 0.0, "length": 0.5, "velocity": 110},
            {"pitch": 42, "start": 0.5, "length": 0.4, "velocity": 95},
            {"pitch": 38, "start": 1.0, "length": 0.5, "velocity": 108},
            {"pitch": 42, "start": 1.5, "length": 0.4, "velocity": 95},
            {"pitch": 49, "start": 2.0, "length": 1.0, "velocity": 105},
        ]
        s_piano = render_single_preset(binary, work, "gm.piano", melodic_phrase)
        s_bass = render_single_preset(binary, work, "gm.electric_bass_finger", melodic_phrase)
        s_strings = render_single_preset(binary, work, "gm.string_ensemble", melodic_phrase)
        s_drums = render_single_preset(binary, work, "gm.drums_standard", drum_phrase)
        four_hashes = {s_piano["sha256"], s_bass["sha256"], s_strings["sha256"], s_drums["sha256"]}
        assert len(four_hashes) == 4, f"presets did not produce 4 distinct waveforms: {four_hashes}"
        for name, st in (("piano", s_piano), ("bass", s_bass), ("strings", s_strings), ("drums", s_drums)):
            assert st["rms"] > 0.001 and st["clipped"] == 0, f"{name} silent or clipped: {st}"
        assert s_drums["midi_channel"] == 9

        # 3. CC64 sustain pedal real acoustic proof
        short_chord = [
            {"pitch": 60, "start": 0.0, "length": 0.5, "velocity": 100},
            {"pitch": 64, "start": 0.0, "length": 0.5, "velocity": 100},
            {"pitch": 67, "start": 0.0, "length": 0.5, "velocity": 100},
        ]
        s_dry = render_single_preset(binary, work / "sustain_dry", "gm.piano", short_chord)
        s_sus = render_single_preset(
            binary,
            work / "sustain_on",
            "gm.piano",
            short_chord,
            cc=[{"controller": 64, "beat": 0.0, "value": 127}, {"controller": 64, "beat": 7.5, "value": 0}],
        )
        assert s_sus["sha256"] != s_dry["sha256"], "CC64 sustain produced identical WAV"
        assert s_sus["tail_rms"] > s_dry["tail_rms"] * 2.0, f"CC64 sustain did not lengthen tail: dry={s_dry['tail_rms']} sus={s_sus['tail_rms']}"

        # 5. Build 4-track 8-bar real band demo WAV
        demo_stats = build_band_demo(binary, work, demo_wav)

        print(f"PRESET_COUNT_FLUIDR3_GM={len(presets)}")
        print(f"FOUR_PRESET_HASHES=piano:{s_piano['sha256'][:12]},bass:{s_bass['sha256'][:12]},strings:{s_strings['sha256'][:12]},drums:{s_drums['sha256'][:12]}")
        print(f"FOUR_PRESET_ACOUSTIC_DISTINCT=PASS")
        print(f"DRUM_CHANNEL10_VERIFIED=PASS")
        print(f"CC64_TAIL_RMS=dry:{s_dry['tail_rms']:.6f},sustain:{s_sus['tail_rms']:.6f}")
        print(f"CC64_SUSTAIN_ACOUSTIC_VERIFIED=PASS")
        print(f"CC_RANGE_PROTECT_AND_REOPEN=PASS")
        print(f"DEMO_WAV_PATH={demo_wav}")
        print(f"DEMO_WAV_STATS=sr:{demo_stats['sample_rate']},dur:{demo_stats['duration_s']:.3f}s,rms:{demo_stats['rms']:.5f},peak:{demo_stats['peak']:.5f},clipped:{demo_stats['clipped']},sha:{demo_stats['sha256'][:12]}")
        print("E09_CLIENT=PASS")


if __name__ == "__main__":
    main()
