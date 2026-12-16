import type { AudioReadingOverrides } from "../../runtime-core/src/audio-reading-store.ts";

import { audioMeterNames } from "./v2-tool-schemas.ts";

export function describeReadingOverrides(overrides: AudioReadingOverrides): string {
  return [overrides.bpm === undefined ? "" : overrides.bpm + " BPM", overrides.key_string,
    overrides.meter ? overrides.meter.numerator + "/" + overrides.meter.denominator : "", overrides.notes].filter(Boolean).join(" · ");
}

export function renderAudioReadingCard(report: Record<string, any>, overrides?: AudioReadingOverrides): string {
  const { tempo, meter, key, sections, low_confidence_warnings: warnings } = report.musical ?? {};
  const confidence = (value: unknown) => typeof value === "number" ? " · 置信度 " + Math.round(value * 100) + "%" : "";
  const candidates = (values: unknown[], format: (value: any) => string) => values?.length ? " · 候选 " + values.map(format).join(" / ") : "";
  const range = report.analyzed_range_seconds;
  const seconds = (value: unknown) => typeof value === "number" ? value.toFixed(2) + "s" : "?";
  const sectionLines = Array.isArray(sections) ? sections.map((section, i) => {
    const energy = Math.round(10 * Math.max(0, Math.min(1, section.energy ?? 0)));
    return "  " + (i + 1) + "  " + seconds(section.start_seconds) + "–" + seconds(section.end_seconds) +
      "  [" + "#".repeat(energy) + "-".repeat(10 - energy) + "]  " + (section.representative_chords?.join(" ") || "—");
  }) : [];
  return [
    "音频阅读 " + report.audio_id + " · " + report.source_ref + " · " + report.source_format,
    "片段 " + seconds(range?.start) + "–" + seconds(range?.end) + " / " + seconds(report.source_duration_seconds) +
      (report.truncated ? " · 已截断 " + (report.truncation_reason ?? "") : ""),
    "BPM " + (tempo?.status === "estimated" ? tempo.bpm + confidence(tempo.confidence) : "未知") +
      candidates(tempo?.candidates, (candidate) => String(candidate.bpm)),
    "拍号 " + (meter?.status === "estimated" ? meter.numerator + "/" + meter.denominator + confidence(meter.confidence) : "未知"),
    "调性 " + (key?.status === "estimated" ? key.key_string + confidence(key.confidence) : "未知") +
      candidates(key?.candidates, (candidate) => String(candidate.key_string)),
    ...(sectionLines.length ? ["段落与代表和弦", ...sectionLines] : ["段落未知"]),
    ...(Array.isArray(warnings) && warnings.length ? ["低置信度提示 " + warnings.join(" · ")] : []),
    ...(overrides ? ["人工校准 " + describeReadingOverrides(overrides)] : []),
    "需人工试听确认。",
  ].join("\n");
}

export function parseReadingOverrides(input: string): AudioReadingOverrides {
  const tokens = /^\s*(bpm|key|meter)=(?:"([^"\r\n]+)"|([^\s"=]+))(?=\s|$)/u;
  const fields = new Map<string, string>();
  let rest = input.trim();
  while (rest) {
    const match = tokens.exec(rest);
    if (!match || fields.has(match[1])) throw new Error('校准参数需要形如 bpm=120 key="C major" meter=4/4');
    fields.set(match[1], match[2] ?? match[3]);
    rest = rest.slice(match[0].length).trimStart();
  }
  if (!fields.size) throw new Error("请提供需要校准的 BPM、调性或拍号");
  const bpmText = fields.get("bpm");
  const bpm = bpmText === undefined ? undefined : Number(bpmText);
  if (bpm !== undefined && (!/^[0-9]+(?:\.[0-9]+)?$/u.test(bpmText!) || bpm < 40 || bpm > 240)) throw new Error("BPM 需要在 40–240 之间");
  const key = fields.get("key")?.trim();
  if (key !== undefined && (!key || key.length > 64 || /[\p{Cc}\p{Cf}]/u.test(key))) throw new Error("无效调性");
  const meterText = fields.get("meter");
  if (meterText !== undefined && !audioMeterNames.includes(meterText)) throw new Error("拍号支持 " + audioMeterNames.join("、"));
  const meter = meterText?.split("/").map(Number);
  return { ...(bpm !== undefined ? { bpm } : {}), ...(key !== undefined ? { key_string: key } : {}),
    ...(meter ? { meter: { numerator: meter[0], denominator: meter[1] } } : {}) };
}
