function midiImportFixture() {
  const vlq = value => {
    const bytes = [value & 127];
    while ((value >>= 7)) bytes.unshift(128 | (value & 127));
    return bytes;
  };
  const name = Buffer.from("导入测试");
  const events = Buffer.from([
    0, 0xff, 3, name.length, ...name,
    0, 0xff, 0x51, 3, 0x09, 0x27, 0xc0, // 100 BPM
    0, 0xff, 0x58, 4, 7, 3, 24, 8, // 7/8
    0, 0xc0, 0, 0, 0xc9, 0,
    0, 0xb0, 64, 127,
    ...vlq(8 * 480), 0x90, 60, 80,
    0, 0x99, 36, 80,
    ...vlq(480), 0x80, 60, 0,
    0, 0x89, 36, 0,
    0, 0xb0, 64, 0,
    ...vlq(87 * 480), 0x90, 72, 80,
    ...vlq(480), 0x80, 72, 0,
    0, 0xff, 0x2f, 0,
  ]);
  const header = Buffer.from("4d546864000000060000000101e04d54726b00000000", "hex");
  header.writeUInt32BE(events.length, 18);
  return Buffer.concat([header, events]);
}

module.exports = { midiImportFixture };
