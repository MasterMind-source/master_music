import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { scoreGrids, type AudioPreset, type ExportFormat, type ScoreGrid, type Track } from "./desktop-types";
import { SafeExport, type SafeCopy } from "./safe-export";

const audioFormats = [
  ["wav", "导出 WAV"], ["flac", "导出 FLAC"], ["mp3", "导出 MP3"], ["m4a", "导出 M4A"],
  ["midi", "导出整曲 MIDI"], ["stems", "导出分轨"], ["daw", "导出 DAW 交接包"],
] as const;

export type ExportModalSlots = {
  headerActions?: ReactNode;
  alternateActions?: ReactNode;
};

export function ExportModal({ tracks, currentTrack, initialTracks, scope, grid, setGrid, packageAudio,
  setPackageAudio, busy, exporting, message, missing, retry, bindAndRetry, copy, confirmCopy,
  dismissCopy, cancel, close, submit, headerActions, alternateActions }: ExportModalSlots & {
  tracks: Track[];
  currentTrack?: string;
  initialTracks: string[] | null;
  scope: string;
  grid: ScoreGrid;
  setGrid(grid: ScoreGrid): void;
  packageAudio: AudioPreset;
  setPackageAudio(audio: AudioPreset): void;
  busy: boolean;
  exporting: boolean;
  message: string;
  missing: Track[];
  retry?: () => void;
  bindAndRetry?: () => void;
  copy?: SafeCopy;
  confirmCopy(copy: SafeCopy): void;
  dismissCopy(): void;
  cancel?: () => void;
  close(): void;
  submit(format: ExportFormat, trackIds?: string[]): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const trackInputs = useRef(new Map<string, HTMLInputElement>());
  const [selected, setSelected] = useState(initialTracks);
  const [anchor, setAnchor] = useState(currentTrack);
  const allIds = tracks.map(track => track.track_id);
  const active = selected === null ? allIds : allIds.filter(id => selected.includes(id));
  const allSelected = allIds.length > 0 && active.length === allIds.length;
  const disabled = busy || exporting;
  const canCancel = !alternateActions && !!cancel;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (!dialog.current?.contains(focused) || (focused instanceof HTMLButtonElement && focused.disabled)) {
      if (canCancel) cancelButton.current?.focus();
      else if (!exporting) closeButton.current?.focus();
    }
  }, [exporting, canCancel]);

  function toggle(id: string, extend: boolean) {
    if (exporting) return;
    const first = anchor ? allIds.indexOf(anchor) : -1;
    const last = allIds.indexOf(id);
    if (extend && first >= 0) {
      setSelected(allIds.slice(Math.min(first, last), Math.max(first, last) + 1));
      return;
    }
    setAnchor(id);
    setSelected(active.includes(id) ? active.filter(track => track !== id) : [...active, id]);
  }

  const actions = alternateActions ?? (
    <>
      <section aria-label="导出范围">
        <div className="export-header-row">
          <small>{scope} · {allSelected ? `全部 ${allIds.length} 轨` : `已选 ${active.length} / ${allIds.length} 轨`}</small>
          <div className="export-scope-buttons">
            <button type="button" disabled={exporting || allSelected || !allIds.length} onClick={() => setSelected(null)}>全选</button>
            <button type="button" disabled={exporting || !currentTrack || !allIds.includes(currentTrack)} onClick={() => {
              if (!currentTrack) return;
              setSelected([currentTrack]); setAnchor(currentTrack);
            }}>仅当前轨</button>
            <button type="button" disabled={exporting || !active.length} onClick={() => setSelected([])}>清空</button>
          </div>
        </div>
        <div className="export-track-list" role="group" aria-label="选择导出音轨">
          {tracks.map(track => <label key={track.track_id} className="export-track-chip" data-checked={active.includes(track.track_id)}
            onClick={event => {
              if (!event.shiftKey) return;
              event.preventDefault();
              trackInputs.current.get(track.track_id)?.focus();
              toggle(track.track_id, true);
            }}>
            <input ref={input => {
              if (input) trackInputs.current.set(track.track_id, input);
              else trackInputs.current.delete(track.track_id);
            }} type="checkbox" checked={active.includes(track.track_id)} disabled={exporting}
              onChange={() => toggle(track.track_id, false)} />
            <span title={track.name}>{track.name}</span>
            {track.kind === "audio" && <small>音频</small>}
          </label>)}
          {!active.length && <small role="status">{allIds.length ? "请至少选择 1 条音轨" : "工程暂无可导出的音轨"}</small>}
        </div>
      </section>
      <section>
        <h3>音频与 DAW</h3>
        <div className="export-format-buttons">
          {audioFormats.map(([format, label]) => <button key={format} type="button" disabled={disabled || !active.length}
            onClick={() => submit(format, allSelected ? undefined : active)}>{label}</button>)}
        </div>
      </section>
      <section>
        <h3>曲谱</h3>
        <div className="export-format-buttons">
          <label>量化（含资料包） <select value={grid} disabled={exporting} onChange={event => setGrid(event.target.value as ScoreGrid)}>
            {scoreGrids.map(option => <option key={option}>{option}</option>)}
          </select></label>
          <button type="button" disabled={disabled || !active.length} onClick={() => submit("pdf", allSelected ? undefined : active)}>导出 PDF 曲谱</button>
          <button type="button" disabled={disabled || !active.length} onClick={() => submit("musicxml", allSelected ? undefined : active)}>导出 MusicXML</button>
        </div>
      </section>
      <section>
        <h3>作品资料 <small>整曲 · 全部音轨</small></h3>
        <div className="export-format-buttons">
          <select aria-label="资料包主混音格式" value={packageAudio} disabled={exporting}
            onChange={event => setPackageAudio(event.target.value as AudioPreset)}>
            <option value="wav">WAV float32</option>
            <option value="flac">FLAC 24-bit</option>
            <option value="mp3">MP3 320k</option>
            <option value="m4a">M4A AAC 256k</option>
          </select>
          <button type="button" disabled={disabled || !allIds.length} onClick={() => submit("package")}>导出作品资料包</button>
          <button type="button" disabled={disabled || !allIds.length} onClick={() => submit("markdown")}>导出歌曲简介</button>
        </div>
      </section>
      {missing.length > 0 && <section className="export-recovery" aria-label="音源处理">
        <p role="status">{missing.some(track => track.sound_binding) ? "请在音源库重连，或更换这些音轨的音色" : "以下音轨需要绑定音色"} · {missing.map(track => track.name).join("、")}</p>
        {retry && <button type="button" disabled={disabled} onClick={retry}>重试导出</button>}
        {bindAndRetry && <button type="button" disabled={disabled} onClick={bindAndRetry}>绑定默认音色并导出</button>}
      </section>}
      {copy && <SafeExport copy={copy} busy={disabled} confirm={confirmCopy} close={dismissCopy} />}
    </>
  );

  return createPortal(<dialog ref={dialog} className="workbench-dialog export-dialog" aria-labelledby="export-title"
    onCancel={event => { event.preventDefault(); if (!exporting) close(); }}>
    <header><h2 id="export-title">导出工程</h2>
      <button ref={closeButton} type="button" aria-label="关闭导出" autoFocus disabled={exporting} onClick={close}>×</button>
      {headerActions}
    </header>
    <div className="export-actions">{actions}</div>
    {!alternateActions && (message || exporting) && <footer>
      <span role="status">{message || (cancel ? "正在导出…" : "正在准备导出…")}</span>
      {cancel && <button ref={cancelButton} type="button" onClick={cancel}>取消导出</button>}
    </footer>}
  </dialog>, document.body);
}
