#!/usr/bin/env python3
"""Controlled offline AMT worker protocol. Optional model packages live in the configured venv."""
import argparse
from bisect import bisect_left, bisect_right
import contextlib
import io
import json
import math
import os
import stat
import sys
import tempfile
from pathlib import Path


sys.path.insert(0, str(Path(__file__).resolve().parent))
from amt_setup import MANIFEST, ModelWeightIdentityError, read_verified
from amt_cache import CacheFull, audition_lease, gpu_lock, private_root, shared_root, stems

PROTOCOL_STDOUT = sys.stdout
BASIC_PITCH_WEIGHT = Path("basic_pitch", "nmp.onnx")
DEMUCS_CHECKPOINT = Path("hub", "checkpoints", "955717e8-8726e21a.th")
DEMUCS_6S_CHECKPOINT = Path("hub", "checkpoints", "5c90dfd2-34c22ccb.th")
DEMUCS_LEGACY_WEIGHT = Path("htdemucs", "demucs.th")
AMT_SAMPLE_RATE = 44100
MAX_STEM_SECONDS = 300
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
    return read_verified(model_dir, relative, identities.get(relative.as_posix()))[0]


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


def pitch_events(path, model, predict, sf, contours):
    """Use 24-second ownership windows with context to keep inference allocations bounded."""
    with sf.SoundFile(path) as audio:
        rate = audio.samplerate
        if len(audio) <= 26 * rate:
            return predict(path, model_or_model_path=model, multiple_pitch_bends=contours)[2]
        result = []
        with tempfile.TemporaryDirectory(prefix="pitch-") as scratch:
            chunk_path = str(Path(scratch) / "chunk.wav")
            for start in range(0, len(audio), 24 * rate):
                end = min(len(audio), start + 24 * rate)
                first, last = max(0, start - rate), min(len(audio), end + rate)
                audio.seek(first)
                sf.write(chunk_path, audio.read(last - first, dtype="float32"), rate, subtype="PCM_16")
                _, _, events = predict(chunk_path, model_or_model_path=model, multiple_pitch_bends=contours)
                result.extend((onset + first / rate, offset + first / rate, pitch, amplitude, contour)
                              for onset, offset, pitch, amplitude, contour in events
                              if start <= onset * rate + first < end)
                if len(result) > 20000:
                    raise CacheFull("transcription_note_limit_exceeded")
        return result


def monophonic_bends(notes):
    bends = []
    prior_end = -math.inf
    for index, (note, contour) in enumerate(notes):
        start = note["start_sec"]
        end = start + note["duration_sec"]
        next_start = notes[index + 1][0]["start_sec"] if index + 1 < len(notes) else math.inf
        isolated = prior_end <= start and end <= next_start
        prior_end = max(prior_end, end)
        if not isolated or contour is None or not len(contour):
            continue
        phrase = []
        previous = 0
        for frame, offset in enumerate(contour):
            # Basic Pitch has three contour bins per semitone.
            value = max(-8192, min(8191, round(int(offset) * 4096 / 3)))
            if value != previous:
                phrase.append({"time_sec": start + frame / len(contour) * (end - start), "value": value})
                previous = value
        if phrase and len(bends) + len(phrase) + 1 <= 8192:
            bends.extend(phrase)
            bends.append({"time_sec": end, "value": 0})
    return bends


def chunked_drums(path, sf):
    result = []
    with sf.SoundFile(path) as audio:
        rate = audio.samplerate
        for start in range(0, len(audio), 20 * rate):
            end = min(len(audio), start + 20 * rate)
            first = max(0, start - rate)
            audio.seek(first)
            block = audio.read(min(len(audio), end + rate) - first, dtype="float32", always_2d=True)
            for note in drum_onsets(block, rate, 60):
                onset = note.pop("start") + first / rate
                if start <= onset * rate < end:
                    length = note.pop("length")
                    result.append({**note, "start_sec": onset, "duration_sec": length})
    return result


def beat_evidence(path, duration, model_dir, identities, loaded, sf, np):
    relative = Path("beat_this/final0.ckpt")
    name = relative.as_posix()
    identity = identities.get(name)
    if MANIFEST[name]["sha256"] and identity is not None:
        try:
            checkpoint, digest = read_verified(model_dir, relative, identity)
            import torch
            from beat_this.inference import Audio2Beats
            device = "cuda" if torch.cuda.is_available() and os.getenv("HME_AMT_DEVICE") != "cpu" else "cpu"
            beats, downbeats = [], []
            with (contextlib.nullcontext() if device == "cpu" else gpu_lock(),
                  sf.SoundFile(path) as audio):
                # Beat This! 1.1.0 forwards file objects to torch.load.
                with io.BytesIO(checkpoint) as local_weights:
                    detector = Audio2Beats(checkpoint_path=local_weights, device=device, dbn=False)
                del checkpoint
                rate = audio.samplerate
                for start in range(0, len(audio), 30 * rate):
                    end = min(len(audio), start + 30 * rate)
                    first, last = max(0, start - 4 * rate), min(len(audio), end + 4 * rate)
                    audio.seek(first)
                    waveform = audio.read(last - first, dtype="float32", always_2d=True).mean(axis=1)
                    chunk_beats, chunk_downbeats = detector(waveform, rate)
                    for target, events in ((beats, chunk_beats), (downbeats, chunk_downbeats)):
                        target.extend(first / rate + float(time) for time in events
                                      if start <= first + float(time) * rate < end)
                del detector
                if device == "cuda":
                    torch.cuda.empty_cache()
            loaded[name] = digest
            return beat_result(beats, downbeats, "beat_this", duration)
        except Exception:
            pass
    try:
        import librosa
        envelope = []
        with sf.SoundFile(path) as audio:
            rate = audio.samplerate
            hop = 512
            for block in audio.blocks(blocksize=hop * 256, dtype="float32", always_2d=True):
                envelope.extend(librosa.onset.onset_strength(y=block.mean(axis=1), sr=rate, hop_length=hop)[:len(block) // hop])
        _, beats = librosa.beat.beat_track(onset_envelope=np.asarray(envelope), sr=rate, hop_length=hop)
        return beat_result(beats * hop / rate, [], "librosa", duration)
    except Exception:
        try:
            with sf.SoundFile(path) as audio:
                rate = audio.samplerate
                hop = max(1, rate // 100)
                envelope = []
                for block in audio.blocks(blocksize=hop * 256, dtype="float32", always_2d=True):
                    complete = len(block) // hop
                    if complete:
                        envelope.extend(np.sqrt(np.mean(block[:complete * hop].reshape(complete, -1) ** 2, axis=1)))
            flux = np.maximum(0, np.diff(np.log1p(100 * np.asarray(envelope)), prepend=0))
            scale = hop / rate
            centered = flux - flux.mean()
            lags = range(round(0.28 / scale), min(len(flux) // 3, round(1.15 / scale)) + 1)
            scores = [(float(np.dot(centered[lag:], centered[:-lag])), lag) for lag in lags]
            score, period = max(scores, default=(0.0, 1))
            if score <= 0.12 * float(np.dot(centered, centered)):
                return beat_result([], [], "dsp", duration)
            phase = max(range(period), key=lambda index: float(flux[index::period].sum()))
            return beat_result((index * scale for index in range(phase, len(flux), period)), [], "dsp", duration)
        except Exception:
            return beat_result([], [], "unavailable", duration)


def beat_result(beats, downbeats, source, duration):
    def times(values):
        return [{"time_sec": time} for time in sorted({float(value) for value in values if 0 <= value <= duration})[:4096]]
    return {"beats_sec": times(beats), "downbeats_sec": times(downbeats), "beat_source": source}


ADTOF_WEIGHT = Path("adtof_pytorch/drums.pt")
PIANO_WEIGHT = Path("bytedance_piano/key_release.pt")
DRUM_GM = {
    "kick": 36, "snare": 38, "hi_hat_closed": 42, "hi_hat_open": 46,
    "tom_low": 45, "tom_mid": 47, "tom_high": 50, "crash": 49, "ride": 51,
}
MAX_CC = 8192


def drum_class_notes(events, duration):
    notes = []
    for onset, label, confidence in events:
        if label not in DRUM_GM or not math.isfinite(onset) or not 0 <= onset < duration:
            raise ValueError("invalid_adtof_class_event")
        if not math.isfinite(confidence) or not 0 <= confidence <= 1:
            raise ValueError("invalid_adtof_confidence")
        notes.append({"start_sec": onset, "duration_sec": min(0.08, duration - onset),
                      "pitch": DRUM_GM[label], "velocity": max(1, round(127 * confidence)),
                      "confidence": confidence})
    return sorted(notes, key=lambda note: (note["start_sec"], note["pitch"]))


def piano_events(result, duration):
    semantics = result["offset_semantics"]
    if semantics not in ("key_release", "acoustic_sustain"):
        raise ValueError("invalid_piano_offset_semantics")
    notes = []
    for onset, release, pitch, velocity in result["notes"]:
        if not (math.isfinite(onset) and math.isfinite(release) and 0 <= onset < min(release, duration)
                and type(pitch) is int and 21 <= pitch <= 108 and type(velocity) is int and 1 <= velocity <= 127):
            raise ValueError("invalid_piano_event")
        notes.append({"start_sec": onset, "duration_sec": min(release, duration) - onset,
                      "pitch": pitch, "velocity": velocity})
    intervals = []
    for start, end in result["pedals"]:
        if not math.isfinite(start) or not math.isfinite(end) or end <= start:
            raise ValueError("invalid_piano_pedal")
        start, end = max(0, start), min(duration, end)
        # Acoustic note offsets already represent the sustain tail. The pedal
        # detections are available in the archive for analysis, while playback
        # receives only the clip-end reset for this mode.
        if start < end and semantics == "key_release":
            intervals.append((start, end))
    merged = []
    for start, end in sorted(intervals):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    # Keep complete down/up pairs and always reserve the clip-end release.
    cc = [{"time_sec": time, "controller": 64, "value": value}
          for start, end in merged[:(MAX_CC - 1) // 2] for time, value in ((start, 127), (end, 0))]
    if not cc or cc[-1]["time_sec"] != duration:
        cc.append({"time_sec": duration, "controller": 64, "value": 0})
    # A retrigger terminates the previous note on the same key.
    notes.sort(key=lambda note: (note["start_sec"], note["pitch"], note["velocity"]))
    next_onsets = {}
    distinct = []
    for note in reversed(notes):
        start, pitch = note["start_sec"], note["pitch"]
        release = min(start + note["duration_sec"], next_onsets.get(pitch, duration))
        if release > start:
            distinct.append({**note, "duration_sec": release - start})
        next_onsets[pitch] = start
    return list(reversed(distinct)), cc


def prune_piano_micro_spikes(notes):
    """Remove isolated high micro-spikes explained by a sustained lower note."""
    by_pitch = {}
    for note in notes:
        by_pitch.setdefault(note["pitch"], []).append(note)
    onsets = {pitch: [note["start_sec"] for note in events] for pitch, events in by_pitch.items()}

    def is_spike(note):
        pitch, start = note["pitch"], note["start_sec"]
        if pitch < 79 or note["duration_sec"] >= 0.020:
            return False
        for nearby in range(pitch - 3, pitch + 4):
            times = onsets.get(nearby, [])
            count = bisect_right(times, start + 0.12) - bisect_left(times, start - 0.12)
            if count > (1 if nearby == pitch else 0):
                return False
        # A nearly simultaneous octave lasting only a few milliseconds can
        # be an overtone even when the model assigns comparable velocities.
        for interval in (12, 19, 24, 28, 31):
            lower = pitch - interval
            index = bisect_right(onsets.get(lower, []), start + 0.008) - 1
            if index < 0:
                continue
            fundamental = by_pitch[lower][index]
            fundamental_end = fundamental["start_sec"] + fundamental["duration_sec"]
            if fundamental["duration_sec"] < 0.08 or fundamental_end < start + note["duration_sec"]:
                continue
            weak_partial = note["velocity"] <= 0.6 * fundamental["velocity"]
            octave_attack = (interval in (12, 24) and note["duration_sec"] < 0.018
                             and abs(start - fundamental["start_sec"]) <= 0.008
                             and note["velocity"] <= 1.1 * fundamental["velocity"]
                             and fundamental["duration_sec"] >= 8 * note["duration_sec"])
            if weak_partial or octave_attack:
                return True
        return False

    return [note for note in notes if not is_spike(note)]


def specialist(path, weight, model_dir, identities, sf, decode):
    name = weight.as_posix()
    if not MANIFEST[name]["sha256"] or MANIFEST[name]["format"] != "torchscript_amt_v1" or name not in identities:
        return None
    try:
        data, digest = read_verified(model_dir, weight, identities[name])
        import torch
        device = "cuda" if torch.cuda.is_available() and os.getenv("HME_AMT_DEVICE") != "cpu" else "cpu"
        model = torch.jit.load(io.BytesIO(data), map_location="cpu").eval()
        del data
        # The pinned export owns preprocessing and chunked inference. It takes
        # mono float32 PCM and sample rate and returns typed TorchScript values.
        samples, rate = sf.read(path, dtype="float32", always_2d=True)
        audio = torch.from_numpy(samples.mean(axis=1))
        del samples
        for execution_device in (("cuda", "cpu") if device == "cuda" else ("cpu",)):
            with contextlib.nullcontext() if execution_device == "cpu" else gpu_lock():
                try:
                    with torch.inference_mode():
                        result = model.to(execution_device)(audio.to(execution_device), rate)
                    return decode(result), digest, execution_device
                except RuntimeError:
                    if execution_device == "cpu":
                        raise
                finally:
                    if execution_device == "cuda":
                        model.to("cpu")
                        torch.cuda.empty_cache()
    except Exception:
        # Optional weights or runtime incompatibilities leave the baseline intact.
        return None


def drums_for(path, model_dir, identities, loaded, sf, duration):
    def decode(result):
        labels, tensor = result
        rows = tensor.tolist()
        if (not labels or len(set(labels)) != len(labels) or any(label not in DRUM_GM for label in labels)
                or len(rows) > 20000):
            raise ValueError("invalid_adtof_class_map")
        events = []
        for onset, index, confidence in rows:
            if not math.isfinite(index) or index != int(index) or not 0 <= index < len(labels):
                raise ValueError("invalid_adtof_class_event")
            events.append((onset, labels[int(index)], confidence))
        return drum_class_notes(events, duration)

    inferred = specialist(path, ADTOF_WEIGHT, model_dir, identities, sf, decode)
    if inferred is None:
        return chunked_drums(path, sf), "dsp_drum_onsets", "cpu"
    notes, digest, device = inferred
    loaded[ADTOF_WEIGHT.as_posix()] = digest
    return notes, "adtof_pytorch", device


def piano_for(path, role, channel, name, model_dir, identities, loaded, sf, duration, fallback, *, prune_spikes=False):
    def decode(result):
        semantics, note_tensor, pedal_tensor = result
        rows = note_tensor.tolist()
        if len(rows) > 20000:
            raise ValueError("invalid_piano_event_count")
        notes = []
        for onset, offset, pitch, velocity in rows:
            if not all(math.isfinite(value) and int(value) == value for value in (pitch, velocity)):
                raise ValueError("invalid_piano_event")
            notes.append((onset, offset, int(pitch), int(velocity)))
        return piano_events({"offset_semantics": semantics, "notes": notes, "pedals": pedal_tensor.tolist()}, duration)

    inferred = specialist(path, PIANO_WEIGHT, model_dir, identities, sf, decode)
    if inferred is None:
        track = fallback(path, role, channel, name, 0)
        track["transcription_source"] = "basic_pitch"
        track["cc"] = [{"time_sec": duration, "controller": 64, "value": 0}]
        return track, "cpu"
    (notes, cc), digest, device = inferred
    if prune_spikes:
        notes = prune_piano_micro_spikes(notes)
    loaded[PIANO_WEIGHT.as_posix()] = digest
    return {"name": "Piano", "role": role, "channel": channel, "program": 0, "confidence": 0.7 if notes else 0,
            "notes": notes, "cc": cc, "transcription_source": "bytedance_piano"}, device


def probe(provider):
    try:
        model_dir, demucs_weight, identities = model_weights(provider)
        if demucs_weight:
            verified_demucs_bytes(model_dir, demucs_weight, identities)
        read_verified(model_dir, BASIC_PITCH_WEIGHT, identities.get(BASIC_PITCH_WEIGHT.as_posix()))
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
            device = "cuda" if provider == "demucs_basic_pitch" and torch.cuda.is_available() and os.getenv("HME_AMT_DEVICE") != "cpu" else "cpu"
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
    parser.add_argument("--stem-lease")
    parser.add_argument("--hold-stems", action="store_true")
    parser.add_argument("--bpm", type=float, default=120.0)
    parser.add_argument("--meter", default="4/4")
    parser.add_argument("--protocol", type=int, choices=(1, 2), default=2)
    parser.add_argument("--source-mode", choices=("full_mix", "solo_piano", "solo_monophonic"))
    args = parser.parse_args()
    if args.stem_lease:
        root = Path(os.environ.get("HME_AMT_CACHE_DIR") or shared_root() / "stems")
        try:
            if not root.is_absolute():
                return 3
            with audition_lease(private_root(root), args.stem_lease):
                emit({"leased": True})
                PROTOCOL_STDOUT.write("\n")
                PROTOCOL_STDOUT.flush()
                sys.stdin.buffer.read(1)
            return 0
        except (OSError, ValueError):
            return 3
    if args.probe:
        return probe(args.probe)
    if not args.mode or not args.input or not os.path.isfile(args.input):
        emit({"error": "invalid_request"})
        return 2
    # The host validates every returned field. Keeping inference imports lazy means the
    # worker remains dependency-free when unconfigured and CI never downloads weights.
    with contextlib.ExitStack() as cleanup:
        with open(os.devnull, "w") as quiet, contextlib.redirect_stdout(quiet):
            return transcribe(args, cleanup)


def transcribe(args, cleanup):
    try:
        model_dir, demucs_weight, identities = model_weights(args.mode)
        import numpy as np
        import soundfile as sf
        info = sf.info(args.input)
        limit = MAX_STEM_SECONDS
        if (info.channels not in (1, 2) or info.samplerate not in (22050, AMT_SAMPLE_RATE)
                or not 0 < info.frames <= limit * info.samplerate):
            emit({"error": "amt_audio_resource_limit_exceeded"})
            return 3
        import onnxruntime as ort
        from basic_pitch.inference import Model, predict
        bpm = args.bpm
        if not math.isfinite(bpm) or bpm <= 0:
            raise ValueError("invalid_bpm")
        duration = info.frames / info.samplerate
        loaded = {}
        weights, digest = read_verified(model_dir, BASIC_PITCH_WEIGHT, identities.get(BASIC_PITCH_WEIGHT.as_posix()))
        model_onnx = Model.__new__(Model)
        model_onnx.model_type = Model.MODEL_TYPES.ONNX
        session_options = ort.SessionOptions()
        session_options.intra_op_num_threads = 2
        model_onnx.model = ort.InferenceSession(weights, sess_options=session_options, providers=["CPUExecutionProvider"])
        loaded[BASIC_PITCH_WEIGHT.as_posix()] = digest
        del weights

        def notes_for(path, role, channel, name, program=None):
            events = pitch_events(path, model_onnx, predict, sf, args.source_mode == "solo_monophonic" or role == "melody")
            notes = []
            for onset, offset, pitch, amplitude, contour in events:
                onset, offset, pitch, amplitude = map(float, (onset, offset, pitch, amplitude))
                if not all(math.isfinite(value) for value in (onset, offset, pitch, amplitude)):
                    continue
                offset = min(duration, offset)
                if not 0 <= pitch <= 127 or not pitch.is_integer() or onset < 0 or offset - onset < 0.01:
                    continue
                note = {"start_sec": onset, "duration_sec": offset - onset, "pitch": int(pitch),
                        "velocity": max(1, min(127, round(45 + 82 * amplitude)))}
                if args.mode == "demucs_basic_pitch":
                    note["confidence"] = min(1, max(0, amplitude))
                notes.append((note, contour))
            notes.sort(key=lambda pair: (pair[0]["start_sec"], pair[0]["pitch"]))
            bends = monophonic_bends(notes) if args.source_mode == "solo_monophonic" or role == "melody" else []
            return {"name": name, "role": role, "channel": channel, **({"program": program} if program is not None else {}),
                    "confidence": 0.7 if notes else 0.0, "notes": [note for note, _ in notes],
                    **({"pitch_bend": bends} if bends else {})}

        tracks = []
        stem_rms_db = {}
        stem_cache_key = None
        device = "cpu"
        if args.mode == "basic_pitch_onnx":
            if args.source_mode == "solo_piano":
                track, device = piano_for(args.input, "lead", 0, "Lead",
                                          model_dir, identities, loaded, sf, duration, notes_for, prune_spikes=True)
                tracks.append(track)
            else:
                tracks.append(notes_for(args.input, "lead", 0, "Lead", 0))
        else:
            import torch
            import torchaudio
            from demucs.apply import apply_model
            from demucs.states import load_model
            torch.set_num_threads(min(4, torch.get_num_threads()))
            expected_sources = set(STEM_TRACKS) if demucs_weight == DEMUCS_6S_CHECKPOINT else {
                "drums", "bass", "other", "vocals"}
            device = "cuda" if torch.cuda.is_available() and os.getenv("HME_AMT_DEVICE") != "cpu" else "cpu"
            checkpoint, digest = read_verified(model_dir, demucs_weight, identities.get(demucs_weight.as_posix()))

            with io.BytesIO(checkpoint) as local_weights:
                model = load_model(torch.load(local_weights, map_location="cpu", weights_only=False))
            del checkpoint
            if set(model.sources) != expected_sources or model.samplerate != AMT_SAMPLE_RATE:
                raise ValueError("invalid_demucs_model")
            loaded[demucs_weight.as_posix()] = digest

            def build(directory):
                with contextlib.nullcontext() if device == "cpu" else gpu_lock():
                    try:
                        model.to(device).eval()
                        separate_stems(args.input, directory, model, device, sf, np, torch, torchaudio, apply_model)
                    finally:
                        if device == "cuda":
                            model.to("cpu")
                            torch.cuda.empty_cache()

            source_bytes = Path(args.input).stat().st_size
            reserve = source_bytes + len(expected_sources) * (4096 + math.ceil(duration * AMT_SAMPLE_RATE) * 4)
            directory = cleanup.enter_context(stems(args.input, digest, device, {name + ".wav" for name in expected_sources},
                                                    reserve, build))
            stem_cache_key = directory.name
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
                    drum_notes, source_label, specialist_device = drums_for(stem_path, model_dir, identities, loaded, sf, duration)
                    confidence = sum(note["confidence"] for note in drum_notes) / max(1, len(drum_notes))
                    track = {"name": name, "role": role, "channel": channel,
                             "confidence": confidence, "notes": drum_notes}
                    track["transcription_source"] = source_label
                    if specialist_device == "cuda":
                        device = "cuda"
                elif source == "piano":
                    track, specialist_device = piano_for(stem_path, role, channel, name,
                                                        model_dir, identities, loaded, sf, duration, notes_for)
                    if specialist_device == "cuda":
                        device = "cuda"
                else:
                    track = notes_for(stem_path, role, channel, name, program)
                track["stem_name"] = source
                tracks.append(track)
        if sum(len(track["notes"]) for track in tracks) > 20000:
            emit({"error": "transcription_note_limit_exceeded"})
            return 3
        evidence = beat_evidence(args.input, duration, model_dir, identities, loaded, sf, np)
        if args.protocol == 1:
            for track in tracks:
                track.pop("pitch_bend", None)
                track.pop("cc", None)
                track.pop("transcription_source", None)
                track["notes"] = normalize_notes([
                    {**{k: v for k, v in note.items() if k not in ("start_sec", "duration_sec")},
                     "start": round(note["start_sec"] * bpm / 60, 6),
                     "length": round(note["duration_sec"] * bpm / 60, 6)}
                    for note in track["notes"]], duration * bpm / 60)
        emit({"protocol_version": args.protocol, "tracks": tracks, "device": device,
              **({"loaded_weights": loaded, **evidence, **({"stem_cache_key": stem_cache_key} if stem_cache_key else {})} if args.protocol == 2 else {}),
              **({"stem_rms_db": stem_rms_db} if stem_rms_db else {})})
        if args.hold_stems:
            PROTOCOL_STDOUT.write("\n")
            PROTOCOL_STDOUT.flush()
            sys.stdin.buffer.read(1)
        return 0
    except (ModelWeightIdentityError, CacheFull) as error:
        emit({"error": str(error)})
        return 3
    except Exception:
        emit({"error": "inference_failed"})
        return 3


if __name__ == "__main__":
    sys.exit(main())
