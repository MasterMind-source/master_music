import { randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PreviewFile, type PreviewAudio } from "./preview-file";

// Only ordinary engine previews: canonical RIFF, interleaved stereo float32 or PCM16.
// Keep file-backed previews bounded even for a full song with natural tails.
export async function monoPreview(source: PreviewAudio): Promise<PreviewAudio> {
  const file = source instanceof Uint8Array ? undefined : source;
  const size = source instanceof Uint8Array ? source.length : source.size;
  const read = async (out: Buffer, position: number) => {
    if (source instanceof Uint8Array) out.set(source.subarray(position, position + out.length));
    else await source.readInto(out, position);
  };
  file?.retain();
  try {
    if (size < 44) throw Error("invalid_preview_wav");
    const header = Buffer.alloc(44);
    await read(header, 0);
    const format = header.readUInt16LE(20), rate = header.readUInt32LE(24), bits = header.readUInt16LE(34);
    const width = bits / 8, bytes = size - 44;
    if (header.toString("ascii", 0, 4) !== "RIFF" || header.readUInt32LE(4) !== size - 8 ||
        header.toString("ascii", 8, 16) !== "WAVEfmt " || header.readUInt32LE(16) !== 16 ||
        header.toString("ascii", 36, 40) !== "data" || header.readUInt32LE(40) !== bytes ||
        header.readUInt16LE(22) !== 2 || !rate || header.readUInt32LE(28) !== rate * width * 2 ||
        header.readUInt16LE(32) !== width * 2 || bytes % (width * 2) ||
        !((format === 3 && bits === 32) || (format === 1 && bits === 16))) throw Error("invalid_preview_wav");
    header.writeUInt32LE(36 + bytes / 2, 4);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(rate * width, 28);
    header.writeUInt16LE(width, 32);
    header.writeUInt32LE(bytes / 2, 40);

    async function* blocks() {
      yield header;
      const block = Buffer.allocUnsafe(65536);
      for (let start = 44; start < size; start += block.length) {
        const chunk = block.subarray(0, size - start);
        await read(chunk, start);
        for (let i = 0; i < chunk.length; i += 2 * width) {
          if (format === 3) chunk.writeFloatLE((chunk.readFloatLE(i) + chunk.readFloatLE(i + 4)) * 0.5, i / 2);
          else chunk.writeInt16LE(Math.round((chunk.readInt16LE(i) + chunk.readInt16LE(i + 2)) * 0.5), i / 2);
        }
        yield chunk.subarray(0, chunk.length / 2);
      }
    }
    const length = 44 + bytes / 2;
    if (!file) {
      const output = new Uint8Array(length);
      let offset = 0;
      for await (const chunk of blocks()) {
        output.set(chunk, offset);
        offset += chunk.length;
      }
      return output;
    }
    const path = join(tmpdir(), "music-mono-" + randomUUID() + ".wav");
    const handle = await open(path, "wx+", 0o600);
    try {
      await handle.writeFile(blocks());
      await rm(path);
      return new PreviewFile(handle, length);
    } catch (error) {
      await handle.close();
      await rm(path, { force: true });
      throw error;
    }
  } finally {
    file?.release();
  }
}
