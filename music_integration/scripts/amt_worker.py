#!/usr/bin/env python3
"""Controlled offline AMT worker protocol. Optional model packages live in the configured venv."""
import argparse
import contextlib
import json
import math
import os
import stat
import sys
from pathlib import Path


PROTOCOL_STDOUT = sys.stdout
BASIC_PITCH_WEIGHT = Path("basic_pitch", "nmp.onnx")
DEMUCS_CHECKPOINT = Path("hub", "checkpoints", "955717e8-8726e21a.th")
DEMUCS_LEGACY_WEIGHT = Path("htdemucs", "demucs.th")


def emit(value):
    PROTOCOL_STDOUT.write(json.dumps(value, separators=(",", ":"), allow_nan=False))
    PROTOCOL_STDOUT.flush()


def normalize_notes(notes, max_beats, tpq=480):
    """Clamp producer notes to the analyzed audio and remove same-pitch tick overlaps."""
    to_tick = lambda beats: math.floor(beats * tpq + 0.5)
    candidates = []
    for note in notes:
        try:
            start = float(note["start"])
            length = float(note["length"])
            pitch = int(note["pitch"])
            velocity = int(note["velocity"])
        except (KeyError, TypeError, ValueError, OverflowError):
            continue
        if (not all(math.isfinite(value) for value in (start, length, max_beats)) or
                start < 0 or start >= max_beats - 0.01 or length <= 0 or
                pitch < 0 or pitch > 127 or velocity < 1 or velocity > 127):
            continue
        length = min(length, max_beats - start)
        if length < 0.01:
            continue
        candidates.append({"start": start, "length": length, "pitch": pitch, "velocity": velocity})
    candidates.sort(key=lambda note: (note["start"], note["pitch"]))

    normalized = []
    for note in candidates:
        previous_index = next((index for index in range(len(normalized) - 1, -1, -1)
                               if normalized[index]["pitch"] == note["pitch"]), None)
        if previous_index is None:
            normalized.append(note)
            continue
        previous = normalized[previous_index]
        start_tick = to_tick(note["start"])
        previous_tick = to_tick(previous["start"])
        previous_end_tick = max(previous_tick + 1,
                                to_tick(previous["start"] + max(0.01, previous["length"])))
        if start_tick == previous_tick:
            if note["velocity"] > previous["velocity"]:
                normalized[previous_index] = note
            elif note["velocity"] == previous["velocity"] and note["length"] > previous["length"]:
                previous["length"] = note["length"]
            continue
        if start_tick >= previous_end_tick:
            normalized.append(note)
            continue

        trimmed_length = min(previous["length"], (start_tick - 1e-6) / tpq - previous["start"])
        trimmed_end_tick = to_tick(previous["start"] + trimmed_length) if trimmed_length > 0 else previous_tick
        if trimmed_length >= 0.01 and trimmed_end_tick > previous_tick and trimmed_end_tick <= start_tick:
            previous["length"] = trimmed_length
            normalized.append(note)
        elif note["velocity"] > previous["velocity"]:
            normalized[previous_index] = note

    return normalized


class ModelWeightIdentityError(ValueError):
    pass


def verify_weight(model_dir, relative, identities):
    error = ModelWeightIdentityError("amt_model_weight_identity_mismatch")
    try:
        mode = model_dir.lstat().st_mode
        if not stat.S_ISDIR(mode) or (mode & 0o222) != 0:
            raise error
        target = model_dir
        for part in relative.parts[:-1]:
            target = target / part
            mode = target.lstat().st_mode
            if not stat.S_ISDIR(mode) or (mode & 0o222) != 0:
                raise error
        weight = os.lstat(target / relative.name)
    except OSError:
        raise error from None
    actual = [str(weight.st_dev), str(weight.st_ino), str(weight.st_size)]
    if (not stat.S_ISREG(weight.st_mode) or weight.st_nlink != 1 or
            (weight.st_mode & 0o222) != 0 or actual != identities.get(relative.as_posix())):
        raise error


def model_weights(provider):
    model_dir = Path(os.environ.get("HME_AMT_MODEL_DIR", ""))
    try:
        identities = json.loads(os.environ.get("HME_AMT_WEIGHT_STAT", "{}"))
    except ValueError:
        raise ModelWeightIdentityError("amt_model_weight_identity_mismatch") from None
    if not model_dir.is_absolute() or not isinstance(identities, dict):
        raise ModelWeightIdentityError("amt_model_weight_identity_mismatch")
    verify_weight(model_dir, BASIC_PITCH_WEIGHT, identities)
    demucs_weight = None
    if provider == "demucs_basic_pitch":
        demucs_weight = DEMUCS_CHECKPOINT if DEMUCS_CHECKPOINT.as_posix() in identities else DEMUCS_LEGACY_WEIGHT
        verify_weight(model_dir, demucs_weight, identities)
    return model_dir, demucs_weight, identities


def probe(provider):
    try:
        model_weights(provider)
        import numpy  # noqa: F401
        import onnxruntime  # noqa: F401
        from basic_pitch.inference import predict  # noqa: F401
        if provider == "basic_pitch_onnx":
            import scipy  # noqa: F401
        else:
            import demucs  # noqa: F401
            import torch  # noqa: F401
            import torchaudio  # noqa: F401
        try:
            import torch
            device = "cuda" if torch.cuda.is_available() else "cpu"
        except ImportError:
            device = "cpu"
        emit({"available": True, "device": device})
    except ModelWeightIdentityError as error:
        emit({"available": False, "reason": str(error)})
    except Exception:
        emit({"available": False, "reason": "dependencies_or_weights_unavailable"})
    return 0


def main():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--probe", choices=("basic_pitch_onnx", "demucs_basic_pitch"))
    parser.add_argument("--mode", choices=("basic_pitch_onnx", "demucs_basic_pitch"))
    parser.add_argument("--input")
    parser.add_argument("--bpm", type=float, default=120.0)
    parser.add_argument("--meter", default="4/4")
    args = parser.parse_args()
    if args.probe:
        return probe(args.probe)
    if not args.mode or not args.input or not os.path.isfile(args.input):
        emit({"error": "invalid_request"})
        return 2
    # The host validates every returned field. Keeping inference imports lazy means the
    # worker remains dependency-free when unconfigured and CI never downloads weights.
    try:
        model_dir, demucs_weight, identities = model_weights(args.mode)
        import numpy as np
        import soundfile as sf
        samples, sample_rate = sf.read(args.input, dtype="float32", always_2d=False)
        if getattr(samples, "ndim", 1) != 1 or sample_rate <= 0:
            raise ValueError("invalid_pcm")
        from basic_pitch.inference import predict
        bpm = max(1.0, args.bpm)
        max_beats = (len(samples) / sample_rate) * bpm / 60.0
        model_path = str(model_dir / BASIC_PITCH_WEIGHT)

        def notes_for(path, role, channel, name, program=None):
            with open(os.devnull, "w") as quiet_stdout, contextlib.redirect_stdout(quiet_stdout):
                verify_weight(model_dir, BASIC_PITCH_WEIGHT, identities)
                _, _, events = predict(path, model_or_model_path=model_path)
                verify_weight(model_dir, BASIC_PITCH_WEIGHT, identities)
            notes = []
            for event in events:
                if len(event) < 4:
                    continue
                onset, offset, pitch, amplitude = event[:4]
                onset, offset, pitch, amplitude = map(float, (onset, offset, pitch, amplitude))
                if not all(math.isfinite(value) for value in (onset, offset, pitch, amplitude)):
                    continue
                if pitch < 0 or pitch > 127 or not pitch.is_integer() or onset < 0 or offset <= onset:
                    continue
                start = round(onset * bpm / 60.0, 6)
                end = round(offset * bpm / 60.0, 6)
                length = max(0.02, round(end - start, 6))
                notes.append({"start": start, "length": length, "pitch": int(pitch),
                              "velocity": max(1, min(127, round(45 + 82 * amplitude)))})
            notes = normalize_notes(notes, max_beats)
            return {"name": name, "role": role, "channel": channel, "program": program,
                    "confidence": 0.7 if notes else 0.0, "notes": notes}

        tracks = []
        device = "cpu"
        if args.mode == "basic_pitch_onnx":
            tracks.append(notes_for(args.input, "lead", 0, "Lead", 0))
        else:
            if demucs_weight == DEMUCS_CHECKPOINT:
                os.environ["TORCH_HOME"] = str(model_dir)
            import torch
            import torchaudio
            from demucs.pretrained import get_model
            from demucs.apply import apply_model
            with open(os.devnull, "w") as quiet_stdout, contextlib.redirect_stdout(quiet_stdout):
                verify_weight(model_dir, demucs_weight, identities)
                if demucs_weight == DEMUCS_CHECKPOINT:
                    model = get_model("htdemucs")
                else:
                    model = get_model("htdemucs", repo=model_dir)
                verify_weight(model_dir, demucs_weight, identities)
                device = "cuda" if torch.cuda.is_available() else "cpu"
                model.to(device).eval()
                waveform = torch.from_numpy(samples if samples.ndim == 2 else np.column_stack((samples, samples))).T.float()
                waveform = torchaudio.functional.resample(waveform, sample_rate, model.samplerate)
                if waveform.shape[0] == 1:
                    waveform = waveform.repeat(2, 1)
                with torch.no_grad():
                    separated = apply_model(model, waveform[None].to(device), device=device, shifts=0, split=True, overlap=0.25)[0].cpu().numpy()
            # Harmonic sources are passed through the same local Basic Pitch ONNX model.
            source_names = list(model.sources)
            for source, role, channel, program, name in (("bass", "bass", 1, 33, "Bass"),
                                                          ("other", "harmony", 2, 48, "Harmony"),
                                                          ("vocals", "melody", 3, 0, "Melody")):
                if source not in source_names:
                    continue
                stem = separated[source_names.index(source)].T
                stem_path = os.path.join(os.path.dirname(args.input), "stem_" + source + ".wav")
                sf.write(stem_path, stem, model.samplerate, subtype="PCM_16")
                tracks.append(notes_for(stem_path, role, channel, name, program))
            # Classify transients over the full spectrum; the 3.5–5 kHz band is a
            # transition zone and is split by relative energy instead of discarded.
            drum = separated[source_names.index("drums")] if "drums" in source_names else None
            drum_notes = []
            if drum is not None:
                mono = drum.mean(axis=0)
                hop = max(1, round(model.samplerate * 0.05))
                window = max(64, round(model.samplerate * 0.046))
                for offset in range(0, len(mono) - window, hop):
                    frame = mono[offset:offset + window]
                    rms = float(np.sqrt(np.mean(frame * frame)))
                    if rms < 0.008:
                        continue
                    power = np.abs(np.fft.rfft(frame * np.hanning(len(frame)))) ** 2
                    freqs = np.fft.rfftfreq(len(frame), 1 / model.samplerate)
                    band = lambda low, high: float(power[(freqs >= low) & (freqs < high)].sum())
                    low, mid, transition, high = band(30, 160), band(160, 3500), band(3500, 5000), band(5000, model.samplerate / 2)
                    candidates = [(low, 36), (mid, 38), (high + transition * 0.35, 42)]
                    energy, pitch = max(candidates)
                    start = round((offset / model.samplerate) * bpm / 60.0 * 4) / 4
                    drum_notes.append({"start": start, "length": 0.08, "pitch": pitch,
                                       "velocity": max(1, min(127, round(50 + rms * 600)))})
            if drum_notes:
                drum_notes = normalize_notes(drum_notes, max_beats)
                tracks.append({"name": "Drums", "role": "drums", "channel": 9, "confidence": 0.55, "notes": drum_notes})
        emit({"protocol_version": 1, "tracks": tracks, "device": device})
        return 0
    except ModelWeightIdentityError as error:
        emit({"error": str(error)})
        return 3
    except Exception:
        emit({"error": "inference_failed"})
        return 3


if __name__ == "__main__":
    sys.exit(main())
