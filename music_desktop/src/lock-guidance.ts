import { mixerReturns, type LockConflict, type Summary } from "./desktop-types.ts";

export function lockGuidance(details?: LockConflict, state?: Summary) {
  const generic = {
    reason: "这次修改可能影响已锁定的内容，已阻止操作。",
    suggestion: "保留锁定范围及相关效果和路由，仅调整不受锁定影响的音轨。",
  };
  if (!details || !Array.isArray(details.locked_track_ids) ||
      !details.locked_track_ids.every(id => typeof id === "string")) return generic;
  if (details.conflict_kind === "global_freeze") return {
    reason: "整个工程已冻结，当前不能修改。",
    suggestion: "保持工程冻结，只分析当前编曲并提出建议，不修改工程。",
  };
  if (!details.locked_track_ids.length) return generic;
  const tracks = details.locked_track_ids.slice(0, 8).map(id =>
    "「" + (state?.tracks.find(t => t.track_id === id)?.name || id).slice(0, 48) + "」").join("、");
  switch (details.conflict_kind) {
    case "group": return { reason: `分组处理会影响已锁定的${tracks}，这次修改已被阻止。`,
      suggestion: "保留该组的成员和处理，仅调整其他未锁定的音轨。" };
    case "shared_return": {
      const bus = state && mixerReturns(state).find(r => r.bus_id === details.bus_id);
      const label = bus?.effects.some(e => e.effect_id === "reverb") || details.bus_id === "reverb" ? "共享混响" :
        bus?.effects.some(e => e.effect_id === "delay") || details.bus_id === "delay" ? "共享延迟" : "共享返回";
      const name = label + (typeof details.bus_id === "string" ? "（" + details.bus_id.slice(0, 64) + "）" : "");
      return { reason: `${tracks}已锁定。改动${name}或送入它的声音，也会改变这条通路的听感。`,
        suggestion: `保留${tracks}及${name}设置和发送来源，仅调整不经过这条通路的其他未锁定音轨。` };
    }
    case "master": return { reason: `主输出会影响已锁定的${tracks}，这次修改已被阻止。`,
      suggestion: `保持主输出及其侧链和${tracks}不变，仅调整其他未锁定音轨。` };
    case "global": return { reason: `这项全局改动会影响已锁定的${tracks}。`,
      suggestion: `保留${tracks}和全局速度、拍号、轨序与独奏状态，只调整其他未锁定音轨。` };
    case "sidechain": return { reason: `这条侧链会控制已锁定的${tracks}的声音强弱。`,
      suggestion: `保留${tracks}及其侧链来源和设置，改调无关的未锁定音轨。` };
    case "track": return { reason: `${tracks}在目标范围内已锁定，此处不能修改。`,
      suggestion: `保留${tracks}的锁定范围，仅调整其他未锁定音轨。` };
    default: return generic;
  }
}
