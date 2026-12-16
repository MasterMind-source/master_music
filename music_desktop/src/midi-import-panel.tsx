import { useLayoutEffect, useRef, useState } from "react";
import type { MidiImportDraft, MidiImportResult, MidiPreviewOptions } from "./desktop-types";

export function midiImportError(error: unknown) {
  const message = String(error);
  if (/midi_preview_(?:expired|mismatch)|stale_expected_revision/.test(message))
    return "工程或预检已更新，请重新预检后确认。";
  if (message.includes("midi_project_track_limit")) return "工程最多可包含 64 轨，请减少本次导入的音轨。";
  if (message.includes("midi_header_invalid")) return "所选文件不是有效的标准 MIDI 文件。";
  if (message.includes("midi_size_limit_exceeded")) return "请选择大小在 16 MiB 以内的 MIDI 文件。";
  return message;
}

export function MidiImportPanel({ id, draft, close, imported }: {
  id: string;
  draft: MidiImportDraft;
  close: () => void;
  imported: (result: MidiImportResult) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef(0);
  const [report, setReport] = useState(draft.preview);
  const [options, setOptions] = useState<MidiPreviewOptions>({
    track_indexes: report.track_indexes,
    timeline_policy: report.timeline_policy,
    trim_leading_silence: report.trim_leading_silence,
  });
  const [token, setToken] = useState(report.preview_id);
  const [checking, setChecking] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [unresolved, setUnresolved] = useState(false);
  const [error, setError] = useState("");
  const source = draft.preview.staged_ref;

  useLayoutEffect(() => {
    dialog.current?.showModal();
    return () => { request.current++; };
  }, []);

  async function preview(next: MidiPreviewOptions) {
    const generation = ++request.current;
    setOptions(next);
    setToken("");
    setChecking(true);
    setError("");
    try {
      const updated = await window.desktop.previewMidi(id, source, next);
      if (request.current !== generation || !updated) return;
      setReport(updated);
      setOptions({ ...next, timeline_policy: updated.timeline_policy });
      setToken(updated.preview_id);
    } catch (cause) {
      if (request.current === generation) setError(midiImportError(cause));
    } finally {
      if (request.current === generation) setChecking(false);
    }
  }
  async function commit() {
    const generation = ++request.current;
    setCommitting(true);
    setToken("");
    setError("");
    try {
      const result = await window.desktop.commitMidi(id, source, token);
      if (request.current !== generation) return;
      if (result.status === "succeeded") {
        await imported(result);
      } else if (result.status === "uncertain" || result.status === "partial") {
        setUnresolved(true);
        setError("导入结果需要核对。请关闭面板，检查工程中的音轨后再操作。");
      } else {
        setError("导入未提交，请重新预检。");
      }
    } catch (cause) {
      if (request.current === generation) setError(midiImportError(cause));
    } finally {
      if (request.current === generation) setCommitting(false);
    }
  }

  const keepOnly = report.project_track_count > 0;
  const canEdit = !committing && !unresolved;
  return (
    <dialog className="midi-import-dialog" aria-labelledby="midi-import-title" ref={dialog}
      onCancel={event => { event.preventDefault(); if (!committing) close(); }}
      onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && ["z", "y"].includes(event.key.toLowerCase()))
          event.preventDefault();
        event.stopPropagation();
      }}>
      <header>
        <h2 id="midi-import-title">导入 MIDI</h2>
        <p>{draft.name}</p>
      </header>
      <ul className="midi-import-tracks" aria-label="MIDI 逻辑轨">
        {report.logical_tracks.map(track => {
          const selected = options.track_indexes.includes(track.logical_track);
          const playable = track.note_count || track.cc_count || track.pitch_bend_count;
          const atCapacity = options.track_indexes.length + report.project_track_count >= 64;
          return (
            <li key={track.logical_track}>
              <label>
                <input type="checkbox" checked={selected}
                  disabled={!canEdit || !playable || (!selected && atCapacity)}
                  onChange={event => {
                    const indexes = event.target.checked
                      ? [...options.track_indexes, track.logical_track].sort((a, b) => a - b)
                      : options.track_indexes.filter(index => index !== track.logical_track);
                    void preview({ ...options, track_indexes: indexes });
                  }} />
                <span>
                  <strong>{track.name.trim() || `MIDI ${track.logical_track + 1}`}</strong>
                  <small>通道 {track.channel + 1}{track.channel === 9 ? " · 鼓组" : ""}</small>
                </span>
              </label>
              <span>{track.note_count} 音符 · {track.cc_count} CC · 音高 {track.pitch_range ? `${track.pitch_range.min}–${track.pitch_range.max}` : "—"}</span>
              <span>{track.instrument ? <>
                {track.instrument.label} <code>{track.instrument.preset_id}</code>
                {track.instrument.standard_kit_fallback && " · 标准鼓组"}
              </> : "缺少匹配的 GM 音色"}</span>
            </li>
          );
        })}
      </ul>
      <div className="midi-import-options">
        <label>时间线策略
          <select value={options.timeline_policy} disabled={!canEdit || keepOnly}
            aria-describedby="midi-import-policy"
            onChange={event => void preview({ ...options, timeline_policy: event.target.value as MidiPreviewOptions["timeline_policy"] })}>
            <option value="keep">保留工程时间线</option>
            <option value="apply">应用 MIDI 速度与拍号</option>
          </select>
        </label>
        <small id="midi-import-policy">{keepOnly
          ? "工程已有音轨，只能保留当前速度与拍号。"
          : `文件包含 ${report.tempo_map_count} 个速度点与 ${report.meter_map_count} 个拍号点。`}</small>
        <label>
          <input type="checkbox" checked={options.trim_leading_silence} disabled={!canEdit}
            onChange={event => void preview({ ...options, trim_leading_silence: event.target.checked })} />
          裁剪前导静音，将首音对齐到第 1 小节
        </label>
        <small>{token && report.leading_silence
          ? `首音前有 ${report.leading_silence.beat.toFixed(3)} 拍。` : ""}音符保留原始节奏，不做量化。</small>
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>
        <span role="status">{committing ? "正在导入…" : checking ? "正在预检…" :
          !options.track_indexes.length ? "请选择要导入的音轨。" :
            token && report.missing_instrument_indexes.length ? "请取消勾选缺少 GM 音色的音轨。" : ""}</span>
        <button type="button" autoFocus disabled={committing} onClick={close}>{unresolved ? "关闭" : "取消"}</button>
        {!token && !checking && canEdit && options.track_indexes.length > 0 &&
          <button type="button" onClick={() => void preview(options)}>重新预检</button>}
        <button type="button" disabled={!canEdit || !token || !!report.missing_instrument_indexes.length}
          onClick={() => void commit()}>确认导入</button>
      </footer>
    </dialog>
  );
}
