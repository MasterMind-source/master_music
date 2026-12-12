function referenceChords({ slowerAfterFive = false, sustained = false } = {}) {
  const rate = 22050;
  const frames = rate * 10;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  const pitches = [130.813, 261.626, 329.628, 391.995];
  for (let frame = 0; frame < frames; frame++) {
    const time = frame / rate;
    const pulse = slowerAfterFive && time >= 5 ? (time - 5) % 0.625 : time % 0.5;
    const envelope = sustained ? Math.min(1, time * 100) : Math.min(1, pulse * 100) * Math.exp(-pulse * 4);
    const chord = pitches.reduce((sum, pitch) => sum + Math.sin(2 * Math.PI * pitch * time), 0);
    wav.writeInt16LE(Math.round(envelope * chord * 6500), 44 + frame * 2);
  }
  return wav;
}

module.exports = { referenceChords };
