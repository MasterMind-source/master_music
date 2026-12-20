import { useEffect, useRef, useState } from "react";
import { resolveSound } from "../../music_integration/sounds";
import type { Desktop, Track } from "./desktop-types";
import { createSoundBrowserRequests } from "./sound-browser-requests";

export function SoundBrowser({
  id,
  track,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  close,
}: {
  id: string;
  track?: Track;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  close: () => void;
}) {
  const [presets, setPresets] = useState<
    Awaited<ReturnType<Desktop["presets"]>>
  >([]);
  const [preset, select] = useState(
    track?.missing_dependency ? "" : track?.sound_binding?.sound_id && track.sound_binding.sound_id !== "sf2.fluidr3_gm"
      ? track.sound_binding.sound_id + "::" + track.sound_binding.preset_id
      : track?.sound_binding?.preset_id ?? "gm.piano",
  );
  const [category, filter] = useState("全部"),
    [query, search] = useState(""),
    [audio, setAudio] = useState(false),
    [localCollapsed, setLocalCollapsed] = useState(false);
  const collapsed = controlledCollapsed ?? localCollapsed;
  const setCollapsed = (next: boolean) => {
    setLocalCollapsed(next);
    onCollapsedChange?.(next);
  };
  const [name, setName] = useState(""),
    [error, report] = useState(""),
    [busy, lock] = useState(false),
    [retry, setRetry] = useState("");
  const [playing, setPlaying] = useState("");
  const [requests] = useState(createSoundBrowserRequests);
  const player = useRef<HTMLAudioElement | null>(null),
    url = useRef("");
  function stop() {
    requests.stopPreview();
    player.current?.pause();
    player.current = null;
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = "";
    setPlaying("");
  }
  function dismiss() {
    requests.cancelConfirmation();
    stop();
    close();
  }
  useEffect(() => {
    let live = true;
    lock(false);
    const load = () => window.desktop.presets(id)
      .then((p) => {
        if (!live) return;
        setPresets(p);
        stop();
        select(previous => p.some(item => item.id === previous) ? previous : "");
      })
      .catch((e) => {
        if (live) report(String(e));
      });
    void load();
    const unsubscribe = window.desktop.onSoundsChanged(task => { if (task === id) void load(); });
    return () => {
      live = false;
      unsubscribe();
      requests.cancelConfirmation();
      stop();
    };
  }, [id, requests]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.defaultPrevented ||
        document.querySelector("dialog[open]")
      )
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
    const token = requests.previewToken();
    setPlaying(key);
    try {
      const bytes = await window.desktop.preview(id, key);
      if (!requests.isCurrentPreview(token)) return;
      url.current = URL.createObjectURL(
        new Blob([bytes], { type: "audio/wav" }),
      );
      const a = new Audio(url.current);
      player.current = a;
      a.onended = () => {
        if (requests.isCurrentPreview(token)) stop();
      };
      await a.play();
    } catch (e) {
      if (requests.isCurrentPreview(token)) {
        stop();
        report(String(e));
      }
    }
  }
  const term = query.trim();
  const exact = term && resolveSound([...new Map(presets.map(p => [p.soundId, {
    sound_id: p.soundId ?? "", display_name: p.source, aliases: p.aliases,
    content_sha256: p.contentSha256, availability: "available",
  }])).values()], term);
  const ids = exact && new Set(exact.matches.map(r => r.sound_id));
  const rows = presets.filter(p =>
    (category === "全部" || category === p.category) &&
    (ids ? ids.has(p.soundId ?? "") : [p.id, p.label, p.source, ...(p.aliases ?? []), ...(p.tags ?? [])]
      .join(" ").toLowerCase().includes(term.toLowerCase())),
  );
  async function confirm() {
    stop();
    await requests.confirm(lock, async isCurrent => {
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
          if (!isCurrent()) return;
          if (s.bindError) {
            setRetry(s.addedTrack!);
            report("音轨已创建，绑定失败：" + s.bindError);
            return;
          }
        }
        if (isCurrent()) close();
      } catch (e) {
        if (isCurrent()) report(String(e));
      }
    });
  }
  return (
    <aside
      className="sound-browser sound-browser-dock"
      role="region"
      aria-label="音色库"
      data-collapsed={collapsed}
    >
      <header>
        <h2>{track ? `更换音色 · ${track.name}` : "音色库 · 添加音轨"}</h2>
        <div className="sound-browser-header-actions">
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-label={collapsed ? "展开音色库" : "折叠音色库"}
            onClick={() => {
              if (!collapsed) stop();
              setCollapsed(!collapsed);
            }}
          >
            {collapsed ? "展开" : "收起"}
          </button>
          <button autoFocus type="button" onClick={dismiss} aria-label="关闭音色库">
            ×
          </button>
        </div>
      </header>
      {!collapsed && (
        <div className="sound-browser-scroll">
          <fieldset disabled={busy} className="sound-browser-body" data-audio={audio}>
          <div className="sound-browser-meta">
            {!audio && !preset && <p role="status">原音色不可用，请重连音源或明确选择替代音色。</p>}
            {!track && !retry && (
              <div className="chips">
                {["MIDI 乐器", "Audio 音频"].map((s, i) => (
                  <button
                    key={s}
                    type="button"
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
            )}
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
              <div className="chips sound-browser-categories">
                {["全部", ...new Set(presets.map((p) => p.category))].map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-pressed={category === c}
                    onClick={() => filter(c)}
                  >
                    {c}
                  </button>
                ))}
              </div>
            )}
            <p role="alert">{error}</p>
            <button
              type="button"
              className="primary"
              disabled={!audio && !rows.some((p) => p.id === preset)}
              onClick={confirm}
            >
              {retry ? "重试绑定" : track ? "绑定音色" : "创建音轨"}
            </button>
          </div>
          {!audio && (
            <div className="sound-browser-catalog">
              <input
                aria-label="搜索音色"
                placeholder="搜索音色…"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
              {exact && exact.ambiguous && <p role="status">找到多个音源，请按 ID 选择音色。</p>}
              {exact && exact.kind === "relink" && <p role="status">内容匹配。请在音源库重连，或手动选择替代音色。</p>}
              <div className="preset-list">
                {rows.map((p) => (
                  <div key={p.id}>
                    <button
                      type="button"
                      aria-pressed={preset === p.id}
                      onClick={() => select(p.id)}
                    >
                      {p.label}
                      <small>{p.soundId === "sf2.fluidr3_gm" ? p.id : p.source + " · " + p.soundId?.slice(-8)}</small>
                    </button>
                    <button
                      type="button"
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
            </div>
          )}
          </fieldset>
        </div>
      )}
    </aside>
  );
}
