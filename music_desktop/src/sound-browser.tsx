import { useEffect, useRef, useState } from "react";
import type { Desktop, Track } from "./desktop-types";

export function SoundBrowser({
  id,
  track,
  close,
}: {
  id: string;
  track?: Track;
  close: () => void;
}) {
  const [presets, setPresets] = useState<
    Awaited<ReturnType<Desktop["presets"]>>
  >([]);
  const [preset, select] = useState(
    track?.sound_binding?.sound_id && track.sound_binding.sound_id !== "sf2.fluidr3_gm"
      ? track.sound_binding.sound_id + "::" + track.sound_binding.preset_id
      : track?.sound_binding?.preset_id ?? "gm.piano",
  );
  const [category, filter] = useState("全部"),
    [query, search] = useState(""),
    [audio, setAudio] = useState(false);
  const [name, setName] = useState(""),
    [error, report] = useState(""),
    [busy, lock] = useState(false),
    [retry, setRetry] = useState("");
  const [playing, setPlaying] = useState("");
  const player = useRef<HTMLAudioElement | null>(null),
    url = useRef(""),
    request = useRef(0);
  function stop() {
    request.current++;
    player.current?.pause();
    player.current = null;
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = "";
    setPlaying("");
  }
  function dismiss() {
    stop();
    close();
  }
  useEffect(() => {
    let live = true;
    const load = () => window.desktop.presets(id)
      .then((p) => {
        if (!live) return;
        setPresets(p);
        select(previous => p.some(item => item.id === previous) ? previous : "gm.piano");
      })
      .catch((e) => {
        if (live) report(String(e));
      });
    void load();
    const unsubscribe = window.desktop.onSoundsChanged(task => { if (task === id) void load(); });
    return () => {
      live = false;
      unsubscribe();
      stop();
    };
  }, [id]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || event.defaultPrevented)
        return;
      event.preventDefault();
      dismiss();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [close]);
  async function audition(key: string) {
    stop();
    if (playing === key) return;
    const token = request.current;
    setPlaying(key);
    try {
      const bytes = await window.desktop.preview(id, key);
      if (token !== request.current) return;
      url.current = URL.createObjectURL(
        new Blob([bytes], { type: "audio/wav" }),
      );
      const a = new Audio(url.current);
      player.current = a;
      a.onended = () => {
        if (token === request.current) stop();
      };
      await a.play();
    } catch (e) {
      if (token === request.current) {
        stop();
        report(String(e));
      }
    }
  }
  const rows = presets.filter(
    (p) =>
      (category === "全部" || category === p.category) &&
      (p.id + " " + p.label + " " + (p.source ?? "")).toLowerCase().includes(query.toLowerCase()),
  );
  async function confirm() {
    lock(true);
    stop();
    const token = request.current;
    try {
      if (track || retry) {
        const s = await window.desktop.summary(id);
        await window.desktop.bind(
          id,
          track?.track_id || retry,
          preset,
          s.revision,
        );
      } else if (audio)
        await window.desktop.addAudio(id, name.trim() || "音频");
      else {
        const s = await window.desktop.add(
          id,
          name.trim() || presets.find((p) => p.id === preset)?.label || "乐器",
          preset,
        );
        if (token !== request.current) return;
        if (s.bindError) {
          setRetry(s.addedTrack!);
          report("音轨已创建，绑定失败：" + s.bindError);
          return;
        }
      }
      if (token === request.current) close();
    } catch (e) {
      if (token === request.current) report(String(e));
    } finally {
      if (token === request.current) lock(false);
    }
  }
  return (
    <aside className="sound-browser" role="dialog" aria-label="声音浏览器">
      <header>
        <h2>{track ? "更换音色" : "添加音轨"}</h2>
        <button onClick={dismiss} aria-label="关闭声音浏览器">
          ×
        </button>
      </header>
      <fieldset disabled={busy}>
        <div className="chips">
          {!track &&
            !retry &&
            ["MIDI 乐器", "Audio 音频"].map((s, i) => (
              <button
                key={s}
                aria-pressed={audio === !!i}
                onClick={() => {
                  stop();
                  setAudio(!!i);
                }}
              >
                {s}
              </button>
            ))}
        </div>
        {!track && !retry && (
          <label>
            轨名
            <input
              value={name}
              placeholder="使用默认名称"
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        )}
        {!audio && (
          <>
            <input
              aria-label="搜索音色"
              placeholder="搜索音色…"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
            <div className="chips">
              {["全部", ...new Set(presets.map((p) => p.category))].map((c) => (
                <button
                  key={c}
                  aria-pressed={category === c}
                  onClick={() => filter(c)}
                >
                  {c}
                </button>
              ))}
            </div>
            <div className="preset-list">
              {rows.map((p) => (
                <div key={p.id}>
                  <button
                    aria-pressed={preset === p.id}
                    onClick={() => select(p.id)}
                  >
                    {p.label}
                    <small>{p.soundId === "sf2.fluidr3_gm" ? p.id : p.source}</small>
                  </button>
                  <button
                    aria-label={
                      playing === p.id ? "停止试听" : "试听 " + p.label
                    }
                    onClick={() => audition(p.id)}
                  >
                    {playing === p.id ? "■" : "▶"}
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
        <p role="alert">{error}</p>
        <button
          className="primary"
          disabled={!audio && !presets.some((p) => p.id === preset)}
          onClick={confirm}
        >
          {retry ? "重试绑定" : track ? "绑定音色" : "创建音轨"}
        </button>
      </fieldset>
    </aside>
  );
}
