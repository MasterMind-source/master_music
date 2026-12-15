#!/usr/bin/env python3
"""Export the official Zenodo 4034264 note+pedal checkpoint without network access.

Architecture and regression decoding adapted from ByteDance piano_transcription
(commit 1ade7dcd4348add669a67c6e6282456c8c6633bd, Apache-2.0).
The converted weights are CC BY 4.0, Qiuqiang Kong, Bochen Li, Xuchen Song,
Yuan Wan and Yuxuan Wang. See the integration README for attribution and usage.
"""

import argparse
import hashlib
import os
from pathlib import Path
import sys
import tempfile
from typing import List, Tuple

# TorchScript serializes some module constants in Python hash order.
if __name__ == "__main__" and os.environ.get("PYTHONHASHSEED") != "0":
    os.execve(sys.executable, [sys.executable, *sys.orig_argv[1:]],
              {**os.environ, "PYTHONHASHSEED": "0"})

import torch
from torch import Tensor, nn
from torch.nn import functional as F


class ConvBlock(nn.Module):
    def __init__(self, inputs: int, outputs: int):
        super().__init__()
        self.conv1 = nn.Conv2d(inputs, outputs, 3, padding=1, bias=False)
        self.conv2 = nn.Conv2d(outputs, outputs, 3, padding=1, bias=False)
        self.bn1 = nn.BatchNorm2d(outputs)
        self.bn2 = nn.BatchNorm2d(outputs)

    def forward(self, x: Tensor) -> Tensor:
        x = self.bn1(self.conv1(x)).relu_()
        x = self.bn2(self.conv2(x)).relu_()
        return F.avg_pool2d(x, (1, 2))


class AcousticModel(nn.Module):
    def __init__(self, classes: int):
        super().__init__()
        self.conv_block1 = ConvBlock(1, 48)
        self.conv_block2 = ConvBlock(48, 64)
        self.conv_block3 = ConvBlock(64, 96)
        self.conv_block4 = ConvBlock(96, 128)
        self.fc5 = nn.Linear(1792, 768, bias=False)
        self.bn5 = nn.BatchNorm1d(768)
        self.gru = nn.GRU(768, 256, 2, batch_first=True, bidirectional=True)
        self.fc = nn.Linear(512, classes)

    def forward(self, x: Tensor) -> Tensor:
        x = self.conv_block1(x)
        x = self.conv_block2(x)
        x = self.conv_block3(x)
        x = self.conv_block4(x).transpose(1, 2).flatten(2)
        x = self.bn5(self.fc5(x).transpose(1, 2)).transpose(1, 2).relu()
        x, _ = self.gru(x)
        return self.fc(x).sigmoid()


class NoteModel(nn.Module):
    def __init__(self):
        super().__init__()
        self.bn0 = nn.BatchNorm2d(229)
        self.frame_model = AcousticModel(88)
        self.reg_onset_model = AcousticModel(88)
        self.reg_offset_model = AcousticModel(88)
        self.velocity_model = AcousticModel(88)
        self.reg_onset_gru = nn.GRU(176, 256, batch_first=True, bidirectional=True)
        self.reg_onset_fc = nn.Linear(512, 88)
        self.frame_gru = nn.GRU(264, 256, batch_first=True, bidirectional=True)
        self.frame_fc = nn.Linear(512, 88)

    def forward(self, mel: Tensor) -> Tensor:
        x = self.bn0(mel.transpose(1, 3)).transpose(1, 3).contiguous()
        frame = self.frame_model(x)
        onset = self.reg_onset_model(x)
        offset = self.reg_offset_model(x)
        velocity = self.velocity_model(x)
        conditioned, _ = self.reg_onset_gru(torch.cat((onset, onset.sqrt() * velocity), dim=2))
        onset = self.reg_onset_fc(conditioned).sigmoid()
        conditioned, _ = self.frame_gru(torch.cat((frame, onset, offset), dim=2))
        frame = self.frame_fc(conditioned).sigmoid()
        return torch.cat((onset, offset, frame, velocity), dim=2)


class PedalModel(nn.Module):
    def __init__(self):
        super().__init__()
        self.bn0 = nn.BatchNorm2d(229)
        self.reg_pedal_onset_model = AcousticModel(1)
        self.reg_pedal_offset_model = AcousticModel(1)
        self.reg_pedal_frame_model = AcousticModel(1)

    def forward(self, mel: Tensor) -> Tensor:
        # As upstream, use pedal frames for down events rather than the onset head.
        x = self.bn0(mel.transpose(1, 3)).transpose(1, 3).contiguous()
        return torch.cat((self.reg_pedal_offset_model(x), self.reg_pedal_frame_model(x)), dim=2)


@torch.jit.script
def resample(wave: Tensor, rate: int) -> Tensor:
    if rate == 16000:
        return wave
    # Windowed sinc with antialias filtering. Integer phase keeps the sampling
    # grid stable across blocks and avoids drift for long clips.
    count = (wave.numel() * 16000 + rate - 1) // rate
    output = wave.new_empty(count)
    cutoff = min(1.0, 16000.0 / rate) * 0.95
    radius = int(16.0 / cutoff) + 1
    taps = torch.arange(-radius, radius + 1, device=wave.device)
    for begin in range(0, count, 8192):
        end = min(count, begin + 8192)
        position = torch.arange(begin, end, device=wave.device) * rate
        indices = position.div(16000, rounding_mode="floor").unsqueeze(1) + taps
        distance = (taps - (position % 16000).unsqueeze(1) / 16000.0) * cutoff
        window = (0.5 + 0.5 * torch.cos(distance * (torch.pi / 16.0))) * (distance.abs() < 16)
        weights = torch.sinc(distance) * window
        weights = weights / weights.sum(dim=1, keepdim=True)
        samples = wave[indices.clamp(0, wave.numel() - 1)]
        output[begin:end] = (samples * weights).sum(dim=1)
    return output


@torch.jit.script
def regression_peaks(values: Tensor, threshold: float, neighbors: int) -> Tuple[Tensor, Tensor]:
    size = values.size(0)
    padded = F.pad(values, (0, 0, neighbors, neighbors))
    center = padded[neighbors:neighbors + size]
    peaks = center > threshold
    for distance in range(neighbors):
        left = neighbors - distance
        right = neighbors + distance
        peaks = peaks & (padded[left:left + size] >= padded[left - 1:left - 1 + size])
        peaks = peaks & (padded[right:right + size] >= padded[right + 1:right + 1 + size])
    left_value = padded[neighbors - 1:neighbors - 1 + size]
    right_value = padded[neighbors + 1:neighbors + 1 + size]
    span = center - torch.minimum(left_value, right_value)
    shifts = (0.5 * (right_value - left_value) / span.clamp_min(1e-8)) * peaks
    return peaks, shifts


@torch.jit.script
def decode_notes(predictions: Tensor, duration: float) -> Tensor:
    onset, offset, frame, velocity = predictions.split(88, dim=1)
    onsets, onset_shift = regression_peaks(onset, 0.3, 2)
    offsets, offset_shift = regression_peaks(offset, 0.3, 4)
    # Search sparse onset/offset indices and frame disappearances per key.
    notes = torch.jit.annotate(List[List[float]], [])
    for key in range(88):
        positions = torch.nonzero(onsets[:, key]).flatten()
        starts: List[int] = positions.tolist()
        stops = torch.nonzero(offsets[:, key]).flatten()
        inactive = torch.nonzero(frame[:, key] <= 0.1).flatten()
        positions = positions + 1
        first_stop: List[int] = torch.searchsorted(stops, positions).tolist()
        first_inactive: List[int] = torch.searchsorted(inactive, positions).tolist()
        for index in range(len(starts)):
            start = starts[index]
            limit = min(start + 600, frame.size(0))
            if index + 1 < len(starts):
                limit = min(limit, starts[index + 1])
            stop = limit
            shift = 0.0
            if first_inactive[index] < inactive.numel():
                disappearance = int(inactive[first_inactive[index]])
                if disappearance < limit:
                    stop = disappearance
                    if first_stop[index] < stops.numel():
                        peak = int(stops[first_stop[index]])
                        if peak <= disappearance and peak - start > disappearance - peak:
                            stop = peak
                    shift = float(offset_shift[stop, key])
            attack = max(0.0, (start + float(onset_shift[start, key])) / 100.0)
            release = min(duration, (stop + shift) / 100.0)
            if release > attack:
                strength = min(127, max(1, int(float(velocity[start, key]) * 128.0)))
                notes.append([attack, release, float(key + 21), float(strength)])
    result = torch.tensor(notes, dtype=torch.float32).reshape(-1, 4)
    return result[result[:, 0].argsort(stable=True)]


@torch.jit.script
def decode_pedals(predictions: Tensor, duration: float) -> Tensor:
    peaks, shifts = regression_peaks(predictions[:, :1], 0.2, 4)
    frame = predictions[:, 1]
    above: List[bool] = (frame >= 0.5).tolist()
    rising: List[bool] = (frame > F.pad(frame, (1, 0))[:-1]).tolist()
    offsets: List[bool] = peaks[:, 0].tolist()
    intervals = torch.jit.annotate(List[List[float]], [])
    down = -1
    low = -1
    for index in range(len(above)):
        if down < 0:
            if above[index] and rising[index]:
                down = index
            continue
        if above[index]:
            low = -1
        elif low < 0:
            low = index
        if offsets[index] or (low >= 0 and index - low >= 10):
            release = (index + float(shifts[index, 0])) / 100.0 if offsets[index] else low / 100.0
            if release > down / 100.0:
                intervals.append([down / 100.0, min(duration, release)])
            down, low = -1, -1
    if down >= 0 and down / 100.0 < duration:
        intervals.append([down / 100.0, duration])
    return torch.tensor(intervals, dtype=torch.float32).reshape(-1, 2)


class PianoExport(nn.Module):
    def __init__(self, mel: Tensor):
        super().__init__()
        self.note = NoteModel()
        self.pedal = PedalModel()
        self.register_buffer("window", torch.hann_window(2048))
        self.register_buffer("mel_filter", mel)

    def forward(self, waveform: Tensor, sample_rate: int) -> Tuple[str, Tensor, Tensor]:
        if waveform.dim() != 1 or waveform.dtype != torch.float32 or not 1000 <= sample_rate <= 384000:
            raise ValueError("expected one-dimensional float32 audio and a valid sample rate")
        duration = waveform.numel() / sample_rate
        if waveform.numel() == 0 or int(torch.count_nonzero(waveform)) == 0:
            return "acoustic_sustain", torch.empty((0, 4)), torch.empty((0, 2))
        samples = resample(waveform, sample_rate)
        # Upstream 10-second segments with 50% overlap. Assign each shared
        # prediction to the segment with the most context and decode once.
        segments = max(1, (samples.numel() + 159999) // 160000)
        samples = F.pad(samples, (0, segments * 160000 - samples.numel()))
        predictions = torch.jit.annotate(List[Tensor], [])
        for index in range(segments * 2 - 1):
            first = 0 if index == 0 else 250
            last = 1000 if index == segments * 2 - 2 else 750
            x = samples[index * 80000:index * 80000 + 160000]
            fft = torch.stft(x, 2048, 160, window=self.window, return_complex=True)
            power = fft.abs().square().transpose(0, 1)
            mel = (power @ self.mel_filter).clamp_min(1e-10).log10() * 10.0
            mel = mel.unsqueeze(0).unsqueeze(0)
            result = torch.cat((self.note(mel), self.pedal(mel)), dim=2)
            predictions.append(result[0, first:last].cpu())
        frames = (waveform.numel() * 100 + sample_rate - 1) // sample_rate
        result = torch.cat(predictions, dim=0)[:frames]
        return "acoustic_sustain", decode_notes(result[:, :352], duration), decode_pedals(result[:, 352:], duration)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with args.checkpoint.open("rb") as checkpoint:
        digest = hashlib.file_digest(checkpoint, "sha256").hexdigest()
        if digest != "c3fa9730725bf4a762f1c14bc80cd5986eacda01b026f5a4a2525cd607876141":
            parser.error("checkpoint SHA-256 does not match the official Zenodo 4034264 file")
        checkpoint.seek(0)
        weights = torch.load(checkpoint, map_location="cpu", weights_only=True)["model"]
    note, pedal = weights["note_model"], weights["pedal_model"]
    mel = note["logmel_extractor.melW"]
    if not torch.equal(mel, pedal["logmel_extractor.melW"]):
        raise ValueError("the note and pedal frontends must share a mel filter")
    model = PianoExport(mel)
    for branch, state in ((model.note, note), (model.pedal, pedal)):
        branch.load_state_dict({
            key: value for key, value in state.items()
            if not key.startswith(("spectrogram_extractor.", "logmel_extractor."))
        }, strict=True)
    archive = torch.jit.script(model.eval())
    with tempfile.NamedTemporaryFile(dir=args.output.parent, delete=False) as output:
        temporary = Path(output.name)
    try:
        with temporary.open("wb") as output:
            torch.jit.save(archive, output, _extra_files={"attribution.txt": __doc__})
        if temporary.stat().st_size > 256 * 1024 * 1024:
            raise ValueError("archive exceeds the AMT model size limit")
        os.replace(temporary, args.output)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
