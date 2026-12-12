import { useEffect, useRef, useState } from "react";
import type { SoundPreviewPreset } from "./desktop-types";

export function SoundAudition({ taskId, soundId }: { taskId: string; soundId: string }) {
  const [presets, setPresets] = useState<SoundPreviewPreset[]>();
  const [selected, setSelected] = useState("");
  const [clip, setClip] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const player = useRef<HTMLAudioElement>(null);

  useEffect(() => {
    let active = true;
    window.desktop.soundPreviewPresets(taskId, soundId).then(items => {
      if (!active) return;
      setPresets(items);
      setSelected(items[0]?.id ?? "");
    }).catch(error => { if (active) setError(String(error)); });
    return () => { active = false; request.current++; };
  }, [taskId, soundId]);

  useEffect(() => {
    if (!clip) return;
    const audio = player.current;
    return () => {
      audio?.pause();
      URL.revokeObjectURL(clip);
    };
  }, [clip]);

  function stop() {
    request.current++;
    player.current?.pause();
    setClip(undefined);
    setLoading(false);
  }

  async function play() {
    if (!selected) return;
    stop();
    const token = request.current;
    setError("");
    setLoading(true);
    try {
      const bytes = await window.desktop.soundPreview(taskId, soundId, selected);
      if (request.current === token) setClip(URL.createObjectURL(new Blob([bytes], { type: "audio/wav" })));
    } catch (error) {
      if (request.current === token) setError(String(error));
    } finally {
      if (request.current === token) setLoading(false);
    }
  }

  return (
    <div className="settings-sound-audition">
      {presets?.length ? (
        <>
          <div>
            <label>试听预设
              <select value={selected} onChange={e => { stop(); setSelected(e.target.value); setError(""); }}>
                {presets.map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
              </select>
            </label>
            <button type="button" onClick={loading || clip ? stop : () => void play()}>
              {loading ? "取消试听" : clip ? "停止试听" : "播放试听"}
            </button>
          </div>
          {loading && <small role="status">正在生成试听…</small>}
          {clip && <audio ref={player} src={clip} autoPlay controls aria-label="音色试听播放器"
            onEnded={stop}
            onError={() => { stop(); setError("无法播放试听音频，请重试。"); }} />}
        </>
      ) : !error && <small role="status">{presets ? "此音源没有可试听的预设。" : "正在读取预设…"}</small>}
      {error && <small role="alert" className="settings-error">{error}</small>}
    </div>
  );
}
