// Engine exports are published by atomic replacement. Keep the opened version
// alive while a cache entry, media URL, or response body still owns it.
import type { FileHandle } from "node:fs/promises";

export class PreviewFile {
  private owners = 1;
  constructor(private handle: FileHandle, readonly size: number, private onClose?: () => void) {}
  retain() { this.owners++; }
  release() {
    if (--this.owners === 0) void this.handle.close().catch(() => {}).finally(this.onClose);
  }
  async readInto(buffer: Uint8Array, position: number) {
    for (let offset = 0; offset < buffer.length;) {
      const { bytesRead } = await this.handle.read(buffer, offset, buffer.length - offset, position + offset);
      if (!bytesRead) throw Error("incomplete_preview");
      offset += bytesRead;
    }
  }
  stream(from: number, to: number) {
    this.retain();
    let position = from, done = false;
    const finish = () => {
      if (!done) { done = true; this.release(); }
    };
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: async controller => {
        try {
          const block = new Uint8Array(Math.min(65536, to - position + 1));
          const { bytesRead } = await this.handle.read(block, 0, block.length, position);
          if (done) return;
          if (!bytesRead) throw Error("incomplete_preview");
          controller.enqueue(block.subarray(0, bytesRead));
          position += bytesRead;
          if (position > to) { controller.close(); finish(); }
        } catch (error) { if (!done) controller.error(error); finish(); }
      },
      cancel: finish,
    });
  }
}
export type PreviewAudio = Uint8Array | PreviewFile;
export type ReferenceAudioType = "audio/wav" | "audio/flac" | "audio/mpeg" | "audio/ogg" | "audio/mp4";
