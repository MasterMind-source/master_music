export const COMPOSITION_GUIDANCE = [
  "从用户想听到的效果出发，结合已有素材选择起点。可以先写旋律、节奏、和声或一个音色，也可以从任意乐段开始。让乐句自身决定呼吸、延续和停顿。",
  "未指定人声时默认创作纯器乐。涉及歌曲时区分歌词文本、MIDI 声乐旋律参考线和合成器实际能呈现的声音，不虚构真人演唱。",
  "写鼓或使用陌生音色时用 music_sound(capabilities) 核对键位。结合谱面、可用的试听证据和用户反馈判断效果，如实说明未听到的内容。",
  "复用伴奏或乐段优先用 copy_section，列出参与复制的 track_ids。规律音符可用循环或简短模式生成。按乐句或小节分段写入并核对回执，避免单次输出巨型 JSON 批次。",
].join("\n");

export const ARRANGEMENT_GUIDANCE = [
  "创作步骤可以跳步或调整顺序。允许留白、做减法、弱奏、重复、无过渡或原样保留。在授权范围内只做有明确目的的修改，目标已达到就直接结束。",
  "密度、力度、活动轨和相对响度是观察依据。区分刻意的轻声与静音、未渲染、绑定错误等技术故障，遵守锁定范围和技术校验。",
].join("\n");

export const VOCAL_MIX_GUIDANCE = [
  "人声与伴奏混音先用 music_inspect 检查音轨与 audio_regions，参考全曲 stem_audit 确认分轨、底噪与遮蔽。先核对 Schema 2.0 和 vocal_fx_v1。若有干净的 room tone 窗口且当前会话允许，在实时工程用 music_mix(action=audio_learn_noise_profile) 学习噪声谱。",
  "按此顺序处理人声：六段 eq 用 hp_freq 做约 80–100 Hz 高通 → noise_reduction 绑定已学习的 profile_id，无合适谱则用自适应模式，reduction_db 先取 6–12 dB → deesser 控制 5–9 kHz 齿音，max_reduction_db 先取 4–8 dB → 用轨道 gain_db 自动化逐句骑乘（推子在插入链之后）→ 插入链继续做减法 EQ，酌减 200–350 Hz 浑浊与 2.5–4 kHz 刺耳 → 串联两个 compressor，先快速削峰再平缓整平 → 向 Return 上的全湿 reverb（spatial_mode=plate，blend=1）轻量发送约 8–12%（发送 gain_db 约 −22 至 −18 dB）。",
  "伴奏用温和的减法 EQ 在实际遮蔽人声的存在感频段留位置。需要动态让位时，用人声触发伴奏轨或组上的 compressor 侧链，轻压整个伴奏频带（full-band ducking）。",
  "主唱干声严禁重度 ping-pong 立体声延迟。mixOnly / previewMix 期间禁止改音高、时序或音符。按已发现的能力和当前权限操作，严格遵守锁定范围。",
  "收尾用全曲 stem_audit（music_analyze(mode=stem_audit) 或宿主提供的审计）和等响度 A/B 候选试听。用完整自然尾的全曲母带渲染单独验峰，确认 true peak 严格 < -0.3 dBTP 后再请用户采纳。零尾审计仅用于诊断。必须等用户明确采纳才可提交，严禁自动提交。",
].join("\n");

const VOCAL_INTENT = /人声|主唱|歌声|演唱|唱腔|录唱|干声|\b(?:vocals?|vox|singing|singer|lead[ _-]voice|a[ _-]?cappella)\b/iu;
const NEGATED_VOCAL = new RegExp(String.raw`(?:不要|无需?|不带|不含|没有|不需要|\b(?:no|without)\b)\s*(?:任何|any\s+)?(?:${VOCAL_INTENT.source})`, "giu");
const MIX_AUDIO = /混(?:音)?(?:一下)?(?:这|那)?(?:份|段|个|条|些)?音频|音频混音|\bmix(?:ing)?\s+(?:(?:this|the|my|that)\s+)?audio\b/iu;
const AUDIO_MIX_INTENT = /音频(?:轨|片段|区域|素材)|导入音频|录音|底噪|去齿音|\baudio[ _-](?:tracks?|regions?|clips?|stems?)\b|\b(?:de[ _-]?ess(?:er|ing)?|noise[ _-]reduction|room[ _-]tone)\b/iu;

export function vocalMixGuidanceFor(text: string, tracks?: readonly unknown[]): string {
  const hasAudioOrVocalTrack = tracks?.some(track => {
    if (!track || typeof track !== "object") return false;
    const { kind, name, role, role_hint, audio_regions, audio_region_count } = track as Record<string, unknown>;
    return kind === "audio" || role === "audio" || (Array.isArray(audio_regions) && audio_regions.length > 0) ||
      (typeof audio_region_count === "number" && audio_region_count > 0) ||
      [name, role, role_hint].some(label => typeof label === "string" && VOCAL_INTENT.test(label.replaceAll("_", " ")));
  });
  return hasAudioOrVocalTrack || VOCAL_INTENT.test(text.replace(NEGATED_VOCAL, " ")) || AUDIO_MIX_INTENT.test(text) || MIX_AUDIO.test(text)
    ? "\n\n" + VOCAL_MIX_GUIDANCE
    : "";
}

export const VOCAL_GUIDANCE = [
  "用户授权修音后，先用 music_inspect(view=vocal_edits) 确认当前候选的人声轨和区域、现有编辑及时间映射。用 music_analyze(mode=vocal_notes, max_notes=64) 分页读取同一区域的原生帧音符，沿 next_start_frame 继续并保持窗口的 end_frame，记下 source_sha256 和当前 revision。",
  "仅在活跃且非 mixOnly 的人声候选内，用独立的 music_revise(action=vocal_patch) 暂存有明确乐句目的的音准或时序改动。传 track_id、region_id、operation_id、expected_revision 和前面读到的 expected_source_sha256。patch 只使用源文件绝对原生帧的半开区间，保留呼吸、滑音和自然颤音。优先做局部、小幅修正，除非用户明确要求，禁止 100% 的机械式自动修音。遇到锁冲突或 stale_vocal_analysis，重新核对当前范围和源身份。",
  "对同一候选版本、相同 track_ids 和同一个工程采样点窗口（start_samples/end_samples），分别用 music_audition_render(action=preview_vocal) 渲染 bypass_vocal_edit=false 和 true。每次使用新 operation_id。再用 music_inspect(view=vocal_edits) 复查目标修正和回执。试听渲染返回元数据和电平，听感以实际播放和用户确认作为依据。",
  "最多做 2–3 轮有具体目标的精修，每轮复听和复查。目标已达到、证据不足或改善停滞时结束精修。",
  "展示候选与干声的 A/B 摘要，标出变更范围和可用的试听证据，等待用户明确采纳。严禁自动提交、保存到实时工程或使用手动编辑入口绕过候选。收到明确采纳后由宿主在发布前用完整自然尾验峰，true peak 必须严格 < -0.3 dBTP。",
].join("\n");

const RETUNE_INTENT = /修音|校音准|(?:修正|调整|校正|编辑|修一下)(?:人声|主唱|演唱)?(?:音高|音准)|音准(?:校正|修正)|(?:人声|主唱|歌声|演唱)(?:音高|音准|时序)|\b(?:retun(?:e|ing)|auto[ _-]?tun(?:e|ing)|pitch[ _-](?:correct(?:ion|ing)?|edit(?:ing)?)|(?:fix|correct|edit|adjust)\s+(?:(?:the|my|this)\s+)?(?:vocal\s+)?(?:pitch|intonation)|tun(?:e|ing)\s+(?:(?:the|my|this)\s+)?(?:vocals?|vox)|(?:vocal|singing)\s+(?:tun(?:e|ing)|timing))\b/iu;
const NEGATED_RETUNE = /不要|无需?|不需要|不用|不做|不修|别|禁止|避免|\b(?:no|without|don['’]t|do not|never|skip|avoid|no need to)\b/iu;
const NON_VOCAL_PITCH = /纯器乐|纯\s*midi|\bmidi\b|\bpitch[ _-]bend\b/iu;
const MIDI_ONLY = /纯器乐|纯\s*midi|\b(?:pure\s+midi|midi[ -]only|only\s+midi)\b/iu;
const EXCLUDE_RETUNE = new RegExp(String.raw`(?:${NEGATED_RETUNE.source})\s*(?:做|修|进行|retune\s+(?:the\s+)?)?(?:${VOCAL_INTENT.source}|修音|校音准|retuning\b|pitch correction\b)`, "iu");

export function vocalGuidanceFor(text: string, tracksOrRegions?: readonly unknown[]): string {
  if (MIDI_ONLY.test(text) || EXCLUDE_RETUNE.test(text)) return "";
  const hasRegion = tracksOrRegions?.some(value => {
    if (!value || typeof value !== "object") return false;
    const { kind, name, role, role_hint, audio_regions, audio_region_count, region_id, source_sha256 } = value as Record<string, unknown>;
    if (kind === "midi") return false;
    if (typeof region_id === "string" && typeof source_sha256 === "string") return true;
    return (Array.isArray(audio_regions) && audio_regions.length > 0) ||
      (typeof audio_region_count === "number" && audio_region_count > 0) ||
      kind === "audio" && [name, role, role_hint].some(label => typeof label === "string" && VOCAL_INTENT.test(label.replaceAll("_", " ")));
  });
  const retune = text.split(/[\n.!?。！？；;，,]|但是|而是|\b(?:but|instead)\b/iu).some(clause => {
    const match = RETUNE_INTENT.exec(clause);
    if (!match || NEGATED_RETUNE.test(clause.slice(0, match.index + match[0].length))) return false;
    return !NON_VOCAL_PITCH.test(clause) || VOCAL_INTENT.test(clause.replace(NEGATED_VOCAL, " "));
  });
  return hasRegion || retune ? "\n\n" + VOCAL_GUIDANCE : "";
}
