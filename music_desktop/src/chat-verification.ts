// Only derive obligations that can be checked against the editor's own receipts.
type Track = { track_id: string; name: string; volume_db?: number };
export type TurnSnapshot = { revision: number; tracks?: Track[]; track_count?: number; selection?: { track_id?: string } };
export type Operation = { name: string; arguments: Record<string, unknown> };
export function gainTarget(text: string) {
  return text.trim().match(/^(?:请)?把(.+?)(?:的音量)?(降低|降|调低|提高|升|调高)\s*(一点|\d+(?:\.\d+)?\s*(?:dB|分贝))[。！!]?$/i);
}
export function ambiguousTracks<T extends { track_id: string; name: string }>(text: string, tracks: T[]) {
  const target = gainTarget(text)?.[1];
  if (!target || tracks.some(t => t.name === target)) return [];
  const matches = tracks.filter(t => t.name.includes(target));
  return matches.length > 1 ? matches : [];
}
export function requestedGain(text: string, snapshot: TurnSnapshot) {
  const match = gainTarget(text);
  const tracks = snapshot.tracks ?? [];
  const exact = tracks.filter(t => t.name === match?.[1]);
  const candidates = exact.length ? exact : tracks.filter(t => t.name.includes(match?.[1] ?? "\0"));
  const track = match && (/^(?:这|这条|这轨|这条轨道)$/.test(match[1])
    ? tracks.find(t => t.track_id === snapshot.selection?.track_id)
    : candidates.length === 1 && (exact.length || snapshot.track_count === tracks.length) ? candidates[0] : undefined);
  return { track, match };
}
export function missingReceipt(text: string, answer: string, snapshot: TurnSnapshot, receipts: Operation[]) {
  // An explicit tool invocation is checkable even for operations outside the
  // gain parser. Explanations, prohibitions and hypothetical examples are not.
  for (const clause of text.split(/[。！？!?；;，,\n]/)) {
    if (/(?:不要|无需|不必|不用|如何|怎么|如果|假设|do not|don't|how to|what if)/i.test(clause)) continue;
    const explicit = clause.match(/(?:调用|使用|执行|用|call|invoke|run)\s*[`「]?\s*(music_(?:inspect|project|arrange|revise|mix|sound|batch|style|analyze|audition_render))\b(?:[`」]?\s*[(（.]\s*(?:(?:view|action)\s*[:=]\s*)?['"`]?([a-z][a-z0-9_]*))?/i);
    if (explicit && !receipts.some(c => c.name === explicit[1] && (!explicit[2] ||
        c.arguments.action === explicit[2] || c.arguments.view === explicit[2])))
      return "没有收到 " + explicit[1] + (explicit[2] ? "." + explicit[2] : "") + " 的成功回执";
  }
  const query = /(?:用|调用|执行|查询|列出|查看|报告|统计|数一下).*(?:checkpoint_list|检查点(?:数量|列表|个数))|(?:list|count) (?:the )?checkpoints/i;
  if (query.test(text) && !/不用|不必|不要(?:查|用|调用)|无需(?:查|用)|如何|怎么用|how to/i.test(text) &&
      !receipts.some(c => c.name === "music_project" && c.arguments.action === "checkpoint_list"))
    return "没有收到检查点列表的成功回执";
  const { track, match } = requestedGain(text, snapshot);
  const amount = match && parseFloat(match[3]);
  const expected = track?.volume_db !== undefined && typeof amount === "number" && Number.isFinite(amount)
    ? track.volume_db + (/降|低/.test(match![2]) ? -amount : amount) : undefined;
  const claimsGain = /(?:已(?:经)?|我把|调到了|降到了|提高到|lowered|reduced|increased).{0,60}(?:音量|分贝|dB|调低|降低|调高)/i.test(answer);
  if (!match && (!claimsGain || !/^(?:请)?(?:把|将|调整|降低|提高|调低|调高|lower|raise|change)/i.test(text))) return;
  if (!track && !claimsGain) return; // A request for clarification can finish without writing.
  const gains = receipts.flatMap(c => c.name === "music_mix" ? [c.arguments] :
    c.name === "music_batch" && Array.isArray(c.arguments.steps) ? c.arguments.steps.filter(s => s?.op === "music_mix_update" || s?.op === "mix_update") : []);
  const lastGain = gains.reverse().find(g => typeof g.volume_db === "number" && (!track || g.track_id === track.track_id));
  if (!lastGain || (expected !== undefined && Math.abs(expected - Number(lastGain.volume_db)) >= 1e-5)) return "没有收到与目标音轨和音量相符的成功回执";
}

// Only exact dB commands with an unambiguous binding can use a receipt in
// place of another model response. Substring/alias resolution stays with the model.
export function exactGainEdit(text: string, snapshot: TurnSnapshot) {
  const { match, track } = requestedGain(text, snapshot);
  if (!track || !match || typeof track.volume_db !== "number" || !Number.isFinite(track.volume_db) ||
      !Number.isSafeInteger(snapshot.revision)) return;
  const selected = /^(这|这条|这轨|这条轨道)$/.test(match[1]);
  if (!selected && (match[1] !== track.name || snapshot.track_count !== snapshot.tracks?.length)) return;
  const change = parseFloat(match[3]);
  if (!Number.isFinite(change) || change <= 0) return;
  return { track, source: selected ? "selection" : "explicit_name",
    targetDb: track.volume_db + (/降|低/.test(match[2]) ? -change : change) };
}

export function confirmedGainReply(
  text: string, snapshot: TurnSnapshot, call: Operation, receipt: Record<string, unknown>,
  style: "producer" | "concise",
): string | undefined {
  if (call.name !== "music_mix" || call.arguments.action !== "update" ||
      Object.keys(call.arguments).some(k => !["action", "track_id", "volume_db", "expected_revision"].includes(k)) ||
      (call.arguments.expected_revision !== undefined && call.arguments.expected_revision !== snapshot.revision) ||
      receipt.status !== "succeeded" || receipt.error_code || receipt.recovery_condition || receipt.recovery_hint ||
      receipt.partial_failure || receipt.warnings || receipt.warning || receipt.payload_truncated ||
      receipt.revision !== snapshot.revision + 1) return;
  const edit = exactGainEdit(text, snapshot);
  const applied = (receipt.mix as { gain_db?: unknown } | undefined)?.gain_db;
  if (!edit || edit.track.track_id !== call.arguments.track_id || typeof applied !== "number" ||
      !Number.isFinite(applied) || call.arguments.volume_db !== applied || Math.abs(applied - edit.targetDb) > 1e-6) return;
  const { track } = edit;
  const concise = `已将「${track.name}」的音量从 ${track.volume_db} dB 调到 ${applied} dB。`;
  return style === "producer" ? concise + "可以播放当前段落，听一下调整后的音量平衡。" : concise;
}
