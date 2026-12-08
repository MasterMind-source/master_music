#!/usr/bin/env python3
"""Controlled offline AMT worker protocol. Optional model packages live in the configured venv."""
import argparse
import contextlib
import hashlib
import io
import json
import math
import os
import stat
import sys
import tempfile
from pathlib import Path


PROTOCOL_STDOUT = sys.stdout
BASIC_PITCH_WEIGHT = Path("basic_pitch", "nmp.onnx")
DEMUCS_CHECKPOINT = Path("hub", "checkpoints", "955717e8-8726e21a.th")
DEMUCS_6S_CHECKPOINT = Path("hub", "checkpoints", "5c90dfd2-34c22ccb.th")
DEMUCS_6S_SHA256 = "34c22ccb381c6f9fdbf324f04e1e2fe21aaaf293f5ded163a162697ff9a02ddd"
DEMUCS_LEGACY_WEIGHT = Path("htdemucs", "demucs.th")
DEMUCS_4S_SHA256 = "8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4"
AMT_SAMPLE_RATE = 44100
MAX_STEM_SECONDS = 60
STEM_TRACKS = {
    "drums": ("drums", 9, None, "Drums"),
    "bass": ("bass", 1, 33, "Bass"),
    "vocals": ("melody", 3, 0, "Vocals"),
    "guitar": ("harmony", 4, 24, "Guitar"),
    "piano": ("harmony", 5, 0, "Piano"),
    "other": ("harmony", 2, 48, "Other"),
}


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
        candidates.append({**note, "start": start, "length": length, "pitch": pitch, "velocity": velocity})
    candidates.sort(key=lambda note: (note["start"], note["pitch"]))

    normalized = []
    last_by_pitch = {}
    for note in candidates:
        previous_index = last_by_pitch.get(note["pitch"])
        if previous_index is None:
            last_by_pitch[note["pitch"]] = len(normalized)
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
            last_by_pitch[note["pitch"]] = len(normalized)
            normalized.append(note)
            continue

        trimmed_length = min(previous["length"], (start_tick - 1e-6) / tpq - previous["start"])
        trimmed_end_tick = to_tick(previous["start"] + trimmed_length) if trimmed_length > 0 else previous_tick
        if trimmed_length >= 0.01 and trimmed_end_tick > previous_tick and trimmed_end_tick <= start_tick:
            previous["length"] = trimmed_length
            last_by_pitch[note["pitch"]] = len(normalized)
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
    return weight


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
        if os.path.lexists(model_dir / DEMUCS_6S_CHECKPOINT):
            demucs_weight = DEMUCS_6S_CHECKPOINT
        elif os.path.lexists(model_dir / DEMUCS_CHECKPOINT):
            demucs_weight = DEMUCS_CHECKPOINT
        else:
            demucs_weight = DEMUCS_LEGACY_WEIGHT
        verify_weight(model_dir, demucs_weight, identities)
    return model_dir, demucs_weight, identities


def verified_demucs_bytes(model_dir, relative, identities):
    expected = verify_weight(model_dir, relative, identities)
    digest = DEMUCS_6S_SHA256 if relative == DEMUCS_6S_CHECKPOINT else DEMUCS_4S_SHA256
    error = ModelWeightIdentityError("amt_model_weight_identity_mismatch")
    if expected.st_size > 96 * 1024 * 1024:
        raise error
    try:
        with os.fdopen(os.open(model_dir / relative, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as weight:
            opened = os.fstat(weight.fileno())
            if ((opened.st_dev, opened.st_ino, opened.st_mode, opened.st_nlink, opened.st_size) !=
                    (expected.st_dev, expected.st_ino, expected.st_mode, expected.st_nlink, expected.st_size)):
                raise error
            data = weight.read(expected.st_size + 1)
    except OSError:
        raise error from None
    if hashlib.sha256(data).hexdigest() != digest:
        raise ModelWeightIdentityError("amt_model_weight_hash_mismatch")
    return data


def separate_stems(input_path, directory, model, device, sf, np, torch, torchaudio, apply_model):
    """Overlap the model context and blend neighboring stereo stem chunks on disk."""
    with sf.SoundFile(input_path) as audio, contextlib.ExitStack() as stack:
        rate = audio.samplerate
        block = 10 * rate
        overlap = rate // 4
        context = rate
        files = {}
        for source in model.sources:
            stem_path = directory / (source + ".wav")
            files[source] = stack.enter_context(sf.SoundFile(
                stem_path, "x", model.samplerate, 2, subtype="PCM_16"))
        tail = None
        for start in range(0, len(audio), block):
            end = min(len(audio), start + block)
            blend_end = min(len(audio), end + overlap) if end < len(audio) else end
            first = max(0, start - context)
            last = min(len(audio), blend_end + context)
            audio.seek(first)
            samples = audio.read(last - first, dtype="float32", always_2d=True)
            waveform = torch.from_numpy(samples.T.copy())
            if waveform.shape[0] == 1:
                waveform = waveform.repeat(2, 1)
            if rate != model.samplerate:
                waveform = torchaudio.functional.resample(waveform, rate, model.samplerate)
            with torch.inference_mode():
                separated = apply_model(model, waveform[None], device=device, shifts=0,
                                        split=True, overlap=0.25)[0].cpu().numpy()
            to_frame = lambda frame: round(frame * model.samplerate / rate)
            begin, finish = (to_frame(frame) - to_frame(first) for frame in (start, end))
            next_end = to_frame(blend_end) - to_frame(first)
            output = separated[:, :, begin:finish]
            if tail is not None:
                count = min(tail.shape[-1], output.shape[-1])
                ratio = np.linspace(0, 1, count + 2, dtype=np.float32)[1:-1]
                output[:, :, :count] = tail[:, :, :count] * (1 - ratio) + output[:, :, :count] * ratio
            tail = separated[:, :, finish:next_end].copy()
            for stem, handle in zip(output, files.values()):
                handle.write(stem.T)


def drum_onsets(samples, rate, bpm):
    """Detect independent attacks in band envelopes averaged across channel powers."""
    import numpy as np

    window = 2048
    hop = round(rate * 0.005)
    frame_seconds = hop / rate
    padded = np.pad(samples, ((window // 2, window // 2), (0, 0)))
    frames = np.lib.stride_tricks.sliding_window_view(padded, window, axis=0)[::hop]
    freqs = np.fft.rfftfreq(window, 1 / rate)
    cuts = np.searchsorted(freqs, (35, 115, 205, 335, 900, 4400, 7600, 11500, 17500))
    taper = np.hanning(window)
    bands = np.empty((len(frames), len(cuts) - 1), dtype=np.float32)
    for first in range(0, len(frames), 256):
        block = np.fft.rfft(frames[first:first + 256] * taper)
        power = (np.abs(block) ** 2).mean(axis=1)
        bands[first:first + len(block)] = np.sqrt(
            np.add.reduceat(power, cuts, axis=1)[:, :-1]) / taper.sum()

    # Low bands are narrow enough to distinguish kick and tom resonances.
    # Snare and cymbal groups combine adjacent bands to tolerate different kits.
    energy = np.column_stack((bands[:, :3], np.linalg.norm(bands[:, 3:5], axis=1),
                              np.linalg.norm(bands[:, 5:], axis=1)))
    log_energy = np.log1p(energy * 140)
    previous = np.pad(log_energy, ((2, 0), (0, 0)))[:-2]
    flux = np.maximum(0, log_energy - previous)
    radius = round(0.30 / frame_seconds)
    neighborhoods = np.lib.stride_tricks.sliding_window_view(
        np.pad(flux, ((radius, radius), (0, 0)), mode="edge"), 2 * radius + 1, axis=0)
    peaks = []
    for first in range(0, len(frames), 256):
        context = neighborhoods[first:first + 256]
        base = np.median(context, axis=-1)
        mad = np.median(np.abs(context - base[..., None]), axis=-1)
        thresholds = base + 4 * mad + 0.10
        for i, band in np.argwhere(flux[first:first + len(context)] > thresholds):
            frame = first + i
            left, right = max(0, frame - 2), min(len(frames), frame + 3)
            if frame != left + np.argmax(flux[left:right, band]):
                continue
            attack = float(energy[frame:min(len(frames), frame + 5), band].max())
            history = energy[max(0, frame - 10):max(0, frame - 4), band]
            floor = float(np.median(history)) if len(history) else 0
            if attack < 0.003 or attack < floor * 1.5 + 0.001:
                continue
            strength = float(flux[frame, band] / thresholds[i, band])
            peaks.append((int(frame), int(band), attack, strength))

    minimum_gaps = {36: 0.052, 38: 0.048, 42: 0.035, 46: 0.18,
                    49: 0.20, 51: 0.11, 45: 0.14, 47: 0.14}
    last_hit = {}
    events = []
    open_hat = None
    last_tom = -math.inf
    for frame, band, attack, strength in sorted(peaks):
        nearby = bands[max(0, frame - 1):frame + 6].max(axis=0)
        onset = max(0, frame * frame_seconds)
        duration = 0.07
        if band < 3:
            # Reject spectral leakage from a much stronger adjacent resonance.
            own = nearby[band]
            if band in (1, 2) and (attack < 0.045 or strength < 1.35 or onset - last_tom < 0.09):
                continue
            if (band and own < nearby[band - 1] * 0.55) or (band < 2 and own < nearby[band + 1] * 0.65):
                continue
            pitch = (36, 45, 47)[band]
        elif band == 3:
            if nearby[3] < 0.12 * nearby[4] or nearby[3:5].max() < nearby[1:3].max() * 0.24:
                continue
            pitch = 38
        else:
            def decay_at(seconds):
                i = frame + round(seconds / frame_seconds)
                return float(energy[i:i + 5, 4].mean()) / attack if i + 5 <= len(energy) else 0

            # Decay and spectral color separate short hats from ringing metal.
            sustain = min(decay_at(0.045), decay_at(0.075))
            tail = decay_at(0.19)
            if sustain >= 0.32 and tail >= 0.24:
                pitch = 49 if nearby[7] >= nearby[5] * 0.8 else 51
                duration = 0.32
            elif sustain >= 0.32 and attack >= 0.04 and strength >= 1.45:
                pitch, duration = 46, 0.22
            else:
                pitch, duration = 42, 0.055
            # A decay ripple must recover a substantial part of the last attack.
            current = last_hit.get("metal")
            if current and onset - current[0] < 0.12 and attack < current[1] * 0.65:
                continue

        previous_hit = last_hit.get(pitch)
        if previous_hit is not None and onset - previous_hit < minimum_gaps[pitch]:
            continue
        last_hit[pitch] = onset
        if pitch in (45, 47):
            last_tom = onset
        if band == 4:
            last_hit["metal"] = (onset, attack)
        if pitch in (42, 46) and open_hat is not None:
            open_hat["length"] = min(open_hat["length"], onset * bpm / 60 - open_hat["start"])
            open_hat = None
        end = min(len(samples) / rate, onset + duration)
        if end <= onset:
            continue
        weighted_attack = attack * 1.25 if pitch == 38 else attack
        note = {"start": onset * bpm / 60, "length": (end - onset) * bpm / 60, "pitch": pitch,
                "velocity": round(25 + 102 * min(1, math.sqrt(weighted_attack / 0.2))),
                "confidence": round(min(0.98, 0.30 + 0.20 * math.log1p(strength)), 4)}
        events.append(note)
        if pitch == 46:
            open_hat = note
    return events


def probe(provider):
    try:
        model_dir, demucs_weight, identities = model_weights(provider)
        if demucs_weight:
            verified_demucs_bytes(model_dir, demucs_weight, identities)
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
    with contextlib.ExitStack() as cleanup:
        return transcribe(args, cleanup)


def transcribe(args, cleanup):
    try:
        model_dir, demucs_weight, identities = model_weights(args.mode)
        import numpy as np
        import soundfile as sf
        info = sf.info(args.input)
        limit = MAX_STEM_SECONDS if args.mode == "demucs_basic_pitch" else 600
        if (info.channels not in (1, 2) or info.samplerate not in (22050, AMT_SAMPLE_RATE)
                or not 0 < info.frames <= limit * info.samplerate):
            emit({"error": "amt_audio_resource_limit_exceeded"})
            return 3
        from basic_pitch.inference import predict
        bpm = args.bpm
        if not math.isfinite(bpm) or bpm <= 0:
            raise ValueError("invalid_bpm")
        max_beats = (info.frames / info.samplerate) * bpm / 60.0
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
                if args.mode == "demucs_basic_pitch":
                    notes[-1]["confidence"] = min(1, max(0, amplitude))
            notes = normalize_notes(notes, max_beats)
            return {"name": name, "role": role, "channel": channel, "program": program,
                    "confidence": 0.7 if notes else 0.0, "notes": notes}

        tracks = []
        stem_rms_db = {}
        device = "cpu"
        if args.mode == "basic_pitch_onnx":
            tracks.append(notes_for(args.input, "lead", 0, "Lead", 0))
        else:
            import torch
            import torchaudio
            from demucs.apply import apply_model
            from demucs.states import load_model
            torch.set_num_threads(min(4, torch.get_num_threads()))
            with open(os.devnull, "w") as quiet_stdout, contextlib.redirect_stdout(quiet_stdout):
                checkpoint = verified_demucs_bytes(model_dir, demucs_weight, identities)
                with io.BytesIO(checkpoint) as local_weights:
                    model = load_model(torch.load(local_weights, map_location="cpu", weights_only=False))
                del checkpoint
                expected_sources = set(STEM_TRACKS) if demucs_weight == DEMUCS_6S_CHECKPOINT else {
                    "drums", "bass", "other", "vocals"}
                if set(model.sources) != expected_sources or model.samplerate != AMT_SAMPLE_RATE:
                    raise ValueError("invalid_demucs_model")
                device = "cuda" if torch.cuda.is_available() else "cpu"
                model.to(device).eval()
                directory = Path(cleanup.enter_context(tempfile.TemporaryDirectory(
                    prefix="stems-", dir=Path(args.input).parent)))
                separate_stems(args.input, directory, model, device, sf, np, torch, torchaudio, apply_model)
            del model
            for source in STEM_TRACKS:
                if source not in expected_sources:
                    continue
                role, channel, program, name = STEM_TRACKS[source]
                stem_path = str(directory / (source + ".wav"))
                # Measure the separated stereo audio, before transcription and without
                # peak normalization. Streaming blocks avoid another full-stem allocation.
                square_sum, sample_count = 0.0, 0
                with sf.SoundFile(stem_path) as stem_audio:
                    for block in stem_audio.blocks(blocksize=65536, dtype="float32", always_2d=True):
                        square_sum += float(np.sum(block.astype(np.float64) ** 2))
                        sample_count += block.size
                stem_rms_db[source] = round(10 * math.log10(max(1e-12, square_sum / max(1, sample_count))), 4)
                if source == "drums":
                    drum, sample_rate = sf.read(stem_path, dtype="float32", always_2d=True)
                    drum_notes = normalize_notes(drum_onsets(drum, sample_rate, bpm), max_beats)
                    confidence = sum(note["confidence"] for note in drum_notes) / max(1, len(drum_notes))
                    track = {"name": name, "role": role, "channel": channel,
                             "confidence": confidence, "notes": drum_notes}
                else:
                    track = notes_for(stem_path, role, channel, name, program)
                track["stem_name"] = source
                tracks.append(track)
        if sum(len(track["notes"]) for track in tracks) > 20000:
            emit({"error": "transcription_note_limit_exceeded"})
            return 3
        emit({"protocol_version": 1, "tracks": tracks, "device": device,
              **({"stem_rms_db": stem_rms_db} if stem_rms_db else {})})
        return 0
    except ModelWeightIdentityError as error:
        emit({"error": str(error)})
        return 3
    except Exception:
        emit({"error": "inference_failed"})
        return 3


if __name__ == "__main__":
    sys.exit(main())
