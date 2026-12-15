// Only derive obligations that can be checked against the editor's own receipts.
type AutomationSummary = { active_parameters?: readonly string[] };
type Track = { track_id: string; name: string; kind?: string; volume_db?: number; automation_summary?: AutomationSummary };

export function hasGainAutomation(value: { automation_summary?: unknown } | null | undefined): boolean {
  const summary = value?.automation_summary as AutomationSummary | undefined;
  return Array.isArray(summary?.active_parameters) && summary.active_parameters.includes("gain_db");
}
type BarRange = { start_bar: number; end_bar: number };
export type TurnSnapshot = {
  revision: number;
  tracks?: Track[];
  track_count?: number;
  sections?: (BarRange & { name: string; role?: string })[];
  selection?: { track_id?: string; bar_range?: BarRange };
};
export type Operation = { name: string; arguments: Record<string, unknown> };

export function requestedVelocity(text: string, snapshot: TurnSnapshot) {
  const match = text.trim().match(/^(?:请)?(?:把|将)(.+?)(?:的)?力度\s*(降低|调低|降|提高|调高|升)\s*(\d+)\s*(?:点)?[。！!]?$/u);
  if (!match) return;
  const [, subject, direction, amount] = match;
  const scope = subject.match(/^(第\s*(?:\d+|[一二两三四五六七八九十])\s*(?:遍|次|个)副歌|第\s*\d+(?:\s*[–—\-到至]\s*\d+)?\s*小节|(?:当前|所选|选定)选区)的?\s*(.+)$/u);
  if (!scope) return;
  const [, location, target] = scope;
  const name = target.replace(/(?:的)?音符$/u, "").trim().replace(/^[「“"]|[」”"]$/gu, "");
  const tracks = snapshot.tracks ?? [];
  const exact = tracks.filter(track => track.name === name);
  const refersToSelection = /^(?:这条轨道|这条轨|这条|该轨道|该轨)$/u.test(name);
  const candidates = refersToSelection
    ? tracks.filter(track => track.track_id === snapshot.selection?.track_id)
    : exact.length ? exact : tracks.filter(track => name && track.name.includes(name));
  if (candidates.length !== 1 || (!refersToSelection && snapshot.track_count !== tracks.length)) {
    const choices = candidates.slice(0, 6).map(track => `「${track.name}」`).join("、");
    return { clarification: choices
      ? `请在编曲台选中要调整的乐器轨，再用“这条轨”发一次。候选有 ${choices}。`
      : "请在编曲台选中要调整的乐器轨，或指定工程里的完整轨道名称。" };
  }
  const track = candidates[0];
  if (track.kind !== "midi") return { clarification: `「${track.name}」是音频轨。请选择一条带音符的乐器轨。` };

  let range: BarRange | undefined;
  const bars = location.match(/^第\s*(\d+)(?:\s*[–—\-到至]\s*(\d+))?\s*小节$/u);
  const chorus = location.match(/^第\s*(\d+|[一二两三四五六七八九十])\s*(?:遍|次|个)副歌$/u);
  if (bars) range = { start_bar: Number(bars[1]) - 1, end_bar: Number(bars[2] ?? bars[1]) };
  else if (chorus) {
    const ordinal = Number(chorus[1]) || "一二三四五六七八九十".indexOf(chorus[1].replace("两", "二")) + 1;
    if (ordinal > 0) {
      const choruses = (snapshot.sections ?? []).filter(({ role, name }) =>
        role === "chorus" || (!role || role === "custom") &&
          /^(?:副歌(?:$|[\s_\d一二三四五六七八九十（(])|chorus(?:\b|[_\d]))/iu.test(name))
        .sort((a, b) => a.start_bar - b.start_bar);
      const targetSection = choruses[ordinal - 1];
      const previous = choruses[ordinal - 2];
      const next = choruses[ordinal];
      if (targetSection && (!previous || previous.end_bar <= targetSection.start_bar) &&
          (!next || targetSection.end_bar <= next.start_bar)) range = targetSection;
    }
  } else if (snapshot.selection?.track_id === track.track_id) range = snapshot.selection.bar_range;
  if (!range || !Number.isSafeInteger(range.start_bar) || !Number.isSafeInteger(range.end_bar) ||
      range.start_bar < 0 || range.end_bar <= range.start_bar) {
    return { clarification: "请明确要修改的小节，例如“第 13–16 小节”，也可以在编曲台选定区间后说“当前选区”。" };
  }
  const delta = Number(amount);
  if (!Number.isInteger(delta) || delta < 1 || delta > 126) return { clarification: "请用 1 到 126 的整数指定力度增减量。" };
  return {
    trackName: track.name,
    plan: { action: "adjust_velocity", track_id: track.track_id, start_bar: range.start_bar, end_bar: range.end_bar,
      velocity_delta: /降|低/u.test(direction) ? -delta : delta },
  };
}

export function matchesVelocityPlan(operation: Operation, plan: NonNullable<ReturnType<typeof requestedVelocity>>["plan"]) {
  return !!plan && operation.name === "music_arrange" &&
    Object.entries(plan).every(([key, value]) => operation.arguments[key] === value);
}
export function gainTarget(text: string) {
  return text.trim().match(/^(?:请)?把(.+?)(?:的音量)?(降低|降|调低|提高|升|调高)\s*(一点|\d+(?:\.\d+)?\s*(?:dB|分贝))[。！!]?$/i);
}
export function isSelectedGainTarget(target?: string) {
  return !!target && /^(这|这条|这轨|这条轨|这条轨道|这条音轨|该轨|该轨道)$/.test(target);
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
  const track = match && (isSelectedGainTarget(match[1])
    ? tracks.find(t => t.track_id === snapshot.selection?.track_id)
    : candidates.length === 1 && (exact.length || snapshot.track_count === tracks.length) ? candidates[0] : undefined);
  return { track, match };
}
export function isBatchMixUpdate(step: Record<string, unknown>) {
  return step.op === "music_mix_update" || step.op === "mix_update" ||
    step.op === "music_mix" && (step.action === "update" || step.action === undefined);
}

export function missingReceipt(text: string, answer: string, snapshot: TurnSnapshot, receipts: Operation[]) {
  // An explicit tool invocation is checkable even for operations outside the
  // gain parser. Explanations, prohibitions and hypothetical examples are not.
  for (const clause of text.split(/[。！？!?；;，,\n]/)) {
    if (/(?:不要|无需|不必|不用|如何|怎么|如果|假设|do not|don't|how to|what if)/i.test(clause)) continue;
    const explicit = clause.match(/(?:调用|使用|执行|用|call|invoke|run)\s*[`「]?\s*(music_(?:inspect|project|arrange|revise|mix|sound|batch|style|analyze|audition_render))\b(?:[`」]?\s*[(（.]\s*(?:(?:view|action|mode)\s*[:=]\s*)?['"`]?([a-z][a-z0-9_]*))?/i);
    if (explicit && !receipts.some(c => c.name === explicit[1] && (!explicit[2] ||
        (c.name === "music_analyze" ? c.arguments.mode === explicit[2] :
          c.arguments.action === explicit[2] || c.arguments.view === explicit[2]))))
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
    c.name === "music_batch" && Array.isArray(c.arguments.steps) ? c.arguments.steps.filter(s => s && isBatchMixUpdate(s)) : []);
  const lastGain = gains.reverse().find(g => typeof g.volume_db === "number" && (!track || g.track_id === track.track_id));
  if (hasGainAutomation(track) && claimsGain && !/自动化|automation|静态|推子|fader/i.test(answer)) {
    return "该轨的增益自动化从首个控制点起覆盖静态推子，请在确认中说明这一点";
  }
  if (!lastGain || (expected !== undefined && Math.abs(expected - Number(lastGain.volume_db)) >= 1e-5)) return "没有收到与目标音轨和音量相符的成功回执";
}

// Only exact dB commands with an unambiguous binding can use a receipt in
// place of another model response. Substring/alias resolution stays with the model.
export function exactGainEdit(text: string, snapshot: TurnSnapshot) {
  const { match, track } = requestedGain(text, snapshot);
  if (!track || hasGainAutomation(track) || !match || typeof track.volume_db !== "number" || !Number.isFinite(track.volume_db) ||
      !Number.isSafeInteger(snapshot.revision)) return;
  const selected = isSelectedGainTarget(match[1]);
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
      hasGainAutomation(receipt) || receipt.status !== "succeeded" || receipt.error_code || receipt.recovery_condition || receipt.recovery_hint ||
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
