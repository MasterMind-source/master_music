import { audioPresets, type AudioPreset, type ExportFormat, type ExportResult } from "./desktop-types";

export type SafeCopy = {
  format: AudioPreset; range: [number, number]; trackIds?: string[]; revision: number;
  peak: number; trim: number;
};

export function safeCopy(result: ExportResult, revision: number, format: ExportFormat,
  range: [number, number], trackIds?: string[]): SafeCopy | undefined {
  const { true_peak_dbtp: peak, suggested_master_trim_db: trim } = result;
  const audio = audioPresets.find(p => p === format);
  if (!audio || !result.true_peak_warning || peak == null || !Number.isFinite(peak) ||
    trim == null || !(trim >= -120 && trim < 0)) return;
  return { format: audio, revision, range, trackIds, peak, trim };
}

export function verifiedCopy(result: ExportResult) {
  const { true_peak_dbtp: peak, master_trim_db: trim } = result;
  if (result.true_peak_warning || peak == null || !Number.isFinite(peak) || peak >= -0.3 ||
      trim == null || !(trim >= -120 && trim < 0)) throw Error("副本未通过真峰值复测，请检查导出结果。");
  return `安全副本已导出 · ${trim.toFixed(2)} dB · 复测 ${peak.toFixed(3)} dBTP（低于 −0.3 dBTP） · ${result.folder}`;
}

export function SafeExport({ copy, busy, confirm, close }: {
  copy: SafeCopy; busy: boolean; confirm(copy: SafeCopy): void; close(): void;
}) {
  return <aside className="mix-notice" role="status" data-testid="safe-export">
    <span>峰值偏高（{copy.peak >= 0 ? "+" : ""}{copy.peak.toFixed(2)} dBTP），仅对本次 {copy.format.toUpperCase()} 副本衰减
      （{copy.trim.toFixed(2)} dB）并复测，不改原工程与音符。</span>
    <button type="button" data-testid="safe-export-confirm" disabled={busy} onClick={() => confirm(copy)}>安全导出副本</button>
    <button type="button" disabled={busy} onClick={close}>保留原导出</button>
  </aside>;
}
