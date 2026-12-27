import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PreviewFile, type PreviewAudio } from "./preview-file.ts";
import type { CandidateOwner, MasterReading, MixBinding, MixResult, MixWindow, Summary } from "./desktop-types.ts";
import { barBeat } from "./transport.ts";
import { mixAlignment, mixCategories, mixChanges, mixerSnapshot } from "./mix-evidence.ts";
import type { projectTransactions } from "./candidate-project.ts";

export async function previewDirectory(root: string) {
  const parent = await realpath(tmpdir());
  const prefix = "master-mix-" + createHash("sha256").update(root).digest("hex").slice(0, 24) + "-";
  for (const name of await readdir(parent)) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(name.slice(prefix.length));
    if (!match) continue;
    try { process.kill(Number(match[1]), 0); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH")
        await rm(join(parent, name), { recursive: true, force: true, maxRetries: 3 });
    }
  }
  return mkdtemp(join(parent, prefix + process.pid + "-"));
}

type Take = { audio: PreviewAudio; meter: MasterReading };
type Preview = Take & Pick<MixResult, "loop" | "start_samples" | "end_samples" | "tail_samples"> & { audio_digest?: string };
type Draft = Omit<MixBinding, "audio_digest"> & {
  project: Summary;
  intent: string;
  result: Omit<MixResult, "categories" | "alignment" | "before" | "state">;
};
export type MixPublisher = (a: PreviewAudio, b: PreviewAudio) => {
  before_audio: string; after_audio: string; revoke?: () => void;
};

async function openCandidate(directory: string, result: Record<string, any>, loop: boolean): Promise<Preview> {
  const { artifact, audio_digest, start_samples, end_samples, tail_samples, ebu_r128 } = result;
  if (typeof artifact !== "string" || !/^[\w.-]+\.wav$/.test(artifact) ||
      !/^[a-f0-9]{64}$/.test(audio_digest) || !ebu_r128 || (loop && tail_samples !== 0))
    throw Error("invalid_preview_artifact");
  const path = join(directory, artifact);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || await realpath(path) !== path) throw Error("invalid_preview_artifact");
  const handle = await open(path, "r");
  try {
    const digest = createHash("sha256");
    for await (const block of handle.createReadStream({ autoClose: false })) digest.update(block);
    if (digest.digest("hex") !== audio_digest) throw Error("preview_digest_mismatch");
    return { audio: new PreviewFile(handle, info.size), start_samples, end_samples, tail_samples, audio_digest,
      meter: { ...ebu_r128, gr_stats: result.gr_stats, suggested_master_trim_db: result.suggested_master_trim_db,
        render_tail_mode: loop ? "zero_tail" : result.tail_truncated ? "truncated_tail" : "natural_tail" } };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

// B is already a zero-tail window. Give the media player a matching A WAV
// so both seek and native loop use the same sample origin, including silence
// beyond A's tail. Never retain an entire file-backed song in renderer memory.
async function baselineWindow(source: PreviewAudio, start: number, end: number, directory: string) {
  const size = source instanceof Uint8Array ? source.length : source.size;
  const read = async (block: Buffer, offset: number) => {
    if (source instanceof Uint8Array) block.set(source.subarray(offset, offset + block.length));
    else await source.readInto(block, offset);
  };
  const header = Buffer.alloc(44);
  await read(header, 0);
  const stride = header.readUInt16LE(32);
  const bytes = (end - start) * stride;
  if (header.toString("ascii", 36, 40) !== "data" || header.readUInt32LE(40) !== size - 44 ||
      ![4, 8].includes(stride) || !Number.isSafeInteger(start) || start < 0 ||
      !Number.isSafeInteger(end) || bytes <= 0 || bytes > 0xffffffff - 36) throw Error("invalid_preview_wav");
  header.writeUInt32LE(bytes + 36, 4);
  header.writeUInt32LE(bytes, 40);
  const path = join(directory, randomUUID() + ".wav");
  const handle = await open(path, "wx+", 0o600);
  try {
    await handle.writeFile(header);
    const block = Buffer.alloc(65536);
    for (let i = 0; i < bytes; i += block.length) {
      const offset = 44 + start * stride + i;
      if (offset >= size) break;
      const part = block.subarray(0, Math.min(bytes - i, size - offset));
      await read(part, offset);
      await handle.writeFile(part);
    }
    await handle.truncate(44 + bytes);
    await rm(path);
    return new PreviewFile(handle, 44 + bytes);
  } catch (error) {
    await handle.close();
    await rm(path, { force: true });
    throw error;
  }
}

function release(take?: Take) {
  if (take && !(take.audio instanceof Uint8Array)) take.audio.release();
}

function beats(timeline: Summary["timeline"], range?: MixWindow) {
  if (range === undefined) return;
  if (!range || typeof range !== "object" || Object.keys(range).length !== 2) throw Error("invalid_range");
  if ("start_bar" in range) {
    if (![range.start_bar, range.end_bar].every(Number.isSafeInteger) || range.start_bar < 0 ||
        range.end_bar <= range.start_bar || range.end_bar > 1_000_000) throw Error("invalid_range");
    return { start_beat: barBeat(timeline, range.start_bar), end_beat: barBeat(timeline, range.end_bar) };
  }
  const { start_beat, end_beat } = range;
  if (!Number.isFinite(start_beat) || !Number.isFinite(end_beat) || start_beat < 0 || end_beat <= start_beat)
    throw Error("invalid_range");
  return { start_beat, end_beat };
}

// Own one A/B pair independently of expiring media URLs. A loop never replaces
// the full-tail reading used for application and the subsequent conversation.
export function mixListening(transactions: ReturnType<typeof projectTransactions>, directory: () => string, changed: () => void) {
  let baseline: Take | undefined, full: Preview | undefined, loop: Preview | undefined;
  let loopA: PreviewFile | undefined;
  let draft: (Draft & CandidateOwner) | undefined, result: Draft["result"] | undefined;
  let original: Summary | undefined;
  let revoke: (() => void) | undefined;
  function clear() {
    revoke?.();
    revoke = undefined;
    release(baseline);
    release(full);
    release(loop);
    loopA?.release();
    loopA = undefined;
    baseline = full = loop = draft = result = original = undefined;
  }
  function pending() {
    return draft && { txn_id: draft.txn_id, candidate_revision: draft.candidate_revision, audio_digest: (loop ?? full)?.audio_digest };
  }
  function requireDraft(binding: Partial<MixBinding>, discard = false) {
    if (!draft || !binding || draft.txn_id !== binding.txn_id || draft.candidate_revision !== binding.candidate_revision ||
        (!discard && pending()?.audio_digest !== binding.audio_digest)) throw Error("stale_mix_preview");
    const owner = transactions.mixOwner(draft.txn_id);
    if (draft.projectId !== owner.projectId || draft.ownerThreadId !== owner.ownerThreadId)
      throw Error("stale_mix_preview");
    return draft;
  }
  function describe(after: MasterReading) {
    const names = Object.fromEntries(original!.tracks.map(t => [t.track_id, t.name]));
    return mixCategories(result!.changes, baseline!.meter, after, names, result!.peak_gate);
  }
  function resignMix(publish?: MixPublisher): MixResult {
    if (draft) requireDraft(pending()!);
    const take = loop ?? full;
    if (!baseline || !result || !take) throw Error("mix_preview_unavailable");
    const { audio, meter, audio_digest, ...window } = take;
    let urls;
    const limitations = [...result.limitations];
    try { urls = publish?.(loopA ?? baseline.audio, audio); }
    catch { limitations.push("试听链接签发失败，可重新获取。"); }
    if (urls) {
      revoke?.();
      revoke = urls.revoke;
    }
    const state = draft ? { state: "ACTIVE" as const, txn_id: draft.txn_id,
      candidate_revision: draft.candidate_revision, audio_digest: audio_digest! } :
      { state: result.group_id ? "COMMITTED" as const : "CURRENT" as const };
    // Compare integrated readings across the same full song, even in a loop.
    const after = full?.meter ?? meter;
    return { ...result, limitations, ...window, ...state,
      before_audio: urls?.before_audio, after_audio: urls?.after_audio, before: baseline.meter, after,
      categories: describe(after), alignment: mixAlignment(baseline.meter.integrated_lufs, after.integrated_lufs) };
  }
  async function previewMix(binding: Partial<MixBinding>, range?: MixWindow, publish?: MixPublisher) {
    const d = requireDraft(binding);
    const window = beats(d.project.timeline, range);
    if (window && !full) throw Error("full_preview_required");
    return transactions.previewMix(d.txn_id, d.candidate_revision, window, async response => {
      requireDraft(binding);
      const take = await openCandidate(directory(), response, !!window);
      let slice: PreviewFile | undefined;
      try {
        if (window) slice = await baselineWindow(baseline!.audio, take.start_samples!, take.end_samples!, directory());
        if (draft !== d) throw Error("stale_mix_preview");
      } catch (error) {
        slice?.release();
        release(take);
        throw error;
      }
      loopA?.release();
      loopA = slice;
      release(loop);
      loop = undefined;
      if (window) loop = { ...take, loop: range };
      else { release(full); full = take; }
      changed();
      return resignMix(publish);
    });
  }
  return {
    pending, clear, previewMix, resignMix,
    dropped(id: string) {
      if (draft?.txn_id === id) { clear(); changed(); }
    },
    start(d: Draft, a: Take, publish?: MixPublisher) {
      const owner = transactions.mixOwner(d.txn_id);
      clear();
      draft = { ...d, ...owner };
      original = d.project;
      result = d.result;
      baseline = a;
      changed();
      return previewMix(pending()!, undefined, publish);
    },
    async discardMix(binding: Partial<MixBinding>) {
      await transactions.api.abortCandidate(requireDraft(binding, true).txn_id);
    },
    async applyMix(binding: MixBinding, publish?: MixPublisher) {
      const d = requireDraft(binding);
      if (!full || !binding.audio_digest) throw Error("full_preview_required");
      const reading = ({ integrated_lufs, true_peak_dbtp, lra_lu }: MasterReading) => ({ integrated_lufs, true_peak_dbtp, lra_lu });
      const mixEvent = { intent: d.intent, before: reading(baseline!.meter), after: reading(full.meter),
        summary: describe(full.meter).map(({title, items}) => ({ title, count: items.length,
          items: items.slice(0, 6).map(s => s.slice(0, 180)) })) };
      const saved = await transactions.api.commitCandidate(d.txn_id, undefined, { verify_true_peak_before_commit: true, candidate_revision: d.candidate_revision, mixEvent })
        .catch(error => { if (transactions.mixFrozen()) throw Error("recovery_required"); throw error; });
      draft = undefined;
      loopA?.release();
      loopA = undefined;
      release(loop);
      loop = undefined;
      result = { ...d.result, revision: saved.revision, group_id: saved.no_op ? undefined : saved.group_id,
        peak_gate: saved.peak_gate };
      changed();
      return resignMix(publish);
    },
    refresh(project: Summary, b: Take, publish?: MixPublisher) {
      if (!baseline || !original || !result || draft) { release(b); throw Error("mix_baseline_unavailable"); }
      release(full);
      full = b;
      const diff = mixChanges(mixerSnapshot(original), mixerSnapshot(project));
      result = { ...result, ...diff, revision: project.revision, group_id: undefined, peak_gate: undefined,
        no_op: !diff.changes.length };
      return resignMix(publish);
    },
  };
}
