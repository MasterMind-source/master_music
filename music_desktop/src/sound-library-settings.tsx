import { useEffect, useRef, useState } from "react";
import type { CatalogSound, Desktop, LocalSound, Summary } from "./desktop-types";
import { resolveSound } from "../../music_integration/packages/core/sound-resolution";
import { Icon } from "./ui-icon";
import { SoundAudition } from "./sound-audition";

const origins: Record<LocalSound["origin"], string> = {
  builtin: "内置",
  imported: "本地导入",
  catalog: "索引下载",
  registered: "工程已注册",
};
const availability: Record<string, string> = {
  available: "可用", missing: "文件缺失", invalid: "文件无效", unsupported: "暂不支持",
};
const formatPurpose: Record<string, string> = {
  sf2: "SoundFont 音色库，用于给 MIDI 音轨分配乐器。",
  sfz: "采样乐器，用于播放多采样音色。",
  wavkit: "打击乐采样组，用于鼓件和节奏编排。",
  lv2: "插件乐器，取决于当前引擎和本机插件环境。",
};

export function SoundLibrarySettings({ id }: { id: string }) {
  const [view, setView] = useState<"local" | "catalog">("local");
  const [local, setLocal] = useState<LocalSound[]>();
  const [project, setProject] = useState<Summary>();
  const [presets, setPresets] = useState<Awaited<ReturnType<Desktop["presets"]>>>([]);
  const [catalog, setCatalog] = useState<CatalogSound[]>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [renaming, rename] = useState<{ id: string; name: string }>();
  const [confirm, setConfirm] = useState<string>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [audition, setAudition] = useState<string>();
  const [category, setCategory] = useState("");

  const request = useRef(0);
  const changing = useRef(false);
  async function load() {
    const token = ++request.current;
    try {
      const sounds = await window.desktop.sounds(id);
      const state = await window.desktop.summary(id);
      const choices = state.tracks.some(t => t.missing_dependency) ? await window.desktop.presets(id) : [];
      if (request.current !== token) return;
      setLocal(sounds);
      setProject(state);
      setPresets(choices);
      setLoadError("");
    } catch (error) {
      if (request.current === token) setLoadError(String(error));
    }
  }
  useEffect(() => {
    let active = true;
    void load();
    const unsubscribe = window.desktop.onSoundsChanged(task => {
      if (task === id) setAudition(undefined);
    });
    const offTracks = window.desktop.onTracksChanged(task => {
      if (task === id && !changing.current) void load();
    });
    window.desktop.soundLibraryCatalog(id).then(result => {
      if (active) setCatalog(result);
    }).catch(error => {
      if (active) setCatalogError(String(error));
    });
    return () => { active = false; request.current++; unsubscribe(); offTracks(); };
  }, [id]);

  async function change<T>(key: string, operation: () => Promise<T | null>, success: string | ((result: T) => string)) {
    if (changing.current) return;
    changing.current = true;
    setBusy(key);
    setNotice("");
    setError("");
    setAudition(undefined);
    try {
      const result = await operation();
      if (result === null) return;
      await load();
      setNotice(typeof success === "string" ? success : success(result));
    } catch (error) {
      setError(String(error));
    } finally {
      changing.current = false;
      setBusy("");
      setConfirm(undefined);
      rename(undefined);
    }
  }

  const missing = project?.tracks.filter(t => t.missing_dependency) ?? [];
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = (...fields: string[]) => words.every(word => fields.join(" ").toLowerCase().includes(word));
  const localRows = local?.filter(sound => !sound.capabilityOnly);
  const exact = query.trim() && resolveSound((localRows ?? []).map(sound => ({
    sound_id: sound.id, display_name: sound.name, aliases: sound.aliases,
    content_sha256: sound.contentSha256, availability: sound.availability, sound,
  })), query.trim());
  const matchingLocal = exact ? exact.matches.map(row => row.sound) : localRows?.filter(sound => matches(sound.name, sound.id, ...(sound.aliases ?? []), ...(sound.tags ?? []), sound.format, sound.purpose ?? "", origins[sound.origin], ...sound.categories, ...sound.usedBy));
  const formatNotes = local?.filter(sound => sound.capabilityOnly && matches(sound.name, sound.format, sound.purpose ?? ""));
  const catalogRows = catalog?.filter(sound => (!category || category === sound.category) &&
    matches(sound.name, sound.category, sound.purpose, sound.license, sound.author, "SF2"));
  function switchView(next: typeof view) {
    setView(next);
    setQuery("");
    setConfirm(undefined);
    setAudition(undefined);
  }
  function auditionButton(sound: LocalSound) {
    if (sound.auditionUnavailable) return null;
    return <button type="button" disabled={!!busy} aria-expanded={audition === sound.id}
      aria-label={(audition === sound.id ? "收起试听 " : "试听音源 ") + sound.name}
      onClick={() => setAudition(audition === sound.id ? undefined : sound.id)}>
      {audition === sound.id ? "收起试听" : "试听"}
    </button>;
  }
  return (
    <section className="settings-pane sound-library-settings">
      <div className="settings-page-title">
        <div><h3>音源库</h3><p>导入的音源由所有创作共享。WAV / FLAC 自动生成 WavKit，单个采样映射到 MIDI 36。</p></div>
      </div>
      <div className="settings-actions sound-library-tabs" aria-label="音源视图">
        <button aria-pressed={view === "local"} onClick={() => switchView("local")}>本地音源{localRows ? ` · ${localRows.length}` : ""}</button>
        <button aria-pressed={view === "catalog"} onClick={() => switchView("catalog")}>精选索引</button>
      </div>
      <div className="sound-library-toolbar">
        <label className="settings-search">
          <Icon name="search" size={15} />
          <input aria-label="筛选音源" placeholder="搜索名称、格式或用途" value={query} onChange={e => { setQuery(e.target.value); setAudition(undefined); }} />
        </label>
        {view === "local" ? (
          <button className="settings-primary" disabled={!!busy} onClick={() => void change("import", () => window.desktop.importSounds(id), result => {
            if (result.failed.length) setError(result.failed.map(item => item.name + " · " + item.message).join("\n"));
            return result.added.length ? `已添加 ${result.added.length} 个音源，可在设置中试听。` : "";
          })}>添加 SF2 / SFZ / WAV / FLAC…</button>
        ) : <select aria-label="筛选音源类别" value={category} onChange={e => { setCategory(e.target.value); setAudition(undefined); }}>
          <option value="">全部类别</option>
          {[...new Set(catalog?.map(sound => sound.category))].map(category => <option key={category}>{category}</option>)}
        </select>}
      </div>
      {busy && <p role="status">{busy.startsWith("library.") ? "正在下载、校验并配置音源…" : "正在更新音源库…"}</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p className="settings-error sound-library-error" role="alert">{error}</p>}
      {view === "local" ? (
        <>
          {!!missing.length && project && <section className="missing-sounds" aria-label="缺失音源">
            <strong>缺失音源 · {missing.length} 轨</strong>
            <p role="alert">涉及缺失轨的播放、导出和听审已阻止。请重连、确认替代，或通过静音和选轨明确排除。</p>
            {missing.map(track => {
              const binding = track.sound_binding;
              const original = local?.find(sound => sound.id === binding?.sound_id);
              const digest = binding?.resource_digest;
              const matches = new Set(local?.filter(sound => digest && sound.digest === digest &&
                sound.availability === "available").map(sound => sound.id));
              const recommended = presets.filter(p => p.soundId && matches.has(p.soundId));
              return <div key={track.track_id}>
                <strong>{track.name} · {original?.name ?? binding?.display_name ?? binding?.sound_id}</strong>
                {digest && <small title={digest}>SHA-256 · {digest.slice(0, 16)}… {recommended.length ? "库中有相同内容" : "可选择原文件校验"}</small>}
                {original?.managed && <button type="button" disabled={!!busy} onClick={() => void change(original.id,
                  () => window.desktop.relinkSound(id, original.id), "已校验音源及采样依赖并重连。")}>重连原文件</button>}
                <form key={project.revision + "-" + project.catalog_revision} onSubmit={e => {
                  e.preventDefault();
                  const preset = String(new FormData(e.currentTarget).get("preset") ?? "");
                  if (preset) void change(track.track_id, () => window.desktop.bind(id, track.track_id, preset, project.revision),
                    "已为「" + track.name + "」替换音色。");
                }}>
                  <select required name="preset" defaultValue="" aria-label={"替代音色 " + track.name} disabled={!!busy}>
                    <option value="">手动选择替代音色…</option>
                    {!!recommended.length && <optgroup label="SHA-256 完全匹配">{recommended.map(p =>
                      <option key={p.id} value={p.id}>{p.source} · {p.label} · {p.soundId?.slice(-8)}</option>)}</optgroup>}
                    <optgroup label="其他可用音色">{presets.filter(p => !p.soundId || !matches.has(p.soundId)).map(p =>
                      <option key={p.id} value={p.id}>{p.source} · {p.label} · {p.soundId?.slice(-8)}</option>)}</optgroup>
                  </select>
                  <button disabled={!!busy}>确认替代</button>
                </form>
              </div>;
            })}
          </section>}
          {exact && exact.ambiguous && <p role="status">找到多个音源，请按音源 ID 确认。</p>}
          {exact && exact.kind === "relink" && <p role="status">入口文件摘要匹配，重连时还会校验采样依赖。</p>}
          {loadError && <p className="settings-error" role="alert">{loadError}</p>}
          {!matchingLocal && !loadError && <p role="status">正在读取本地音源…</p>}
          {matchingLocal?.length === 0 && <p>{query.trim() ? "没有匹配的本地音源。" : "此创作还没有可列出的本地音源。"}</p>}
          {matchingLocal?.map(sound => (
            <section className="resource-row sound-resource-card" key={sound.id}>
              <div>
                <div className="settings-card-title"><strong>{sound.name}</strong><span>{origins[sound.origin]}</span></div>
                <small>{sound.format.toUpperCase()} · {sound.count} 个预设 · {availability[sound.availability] ?? sound.availability}</small>
                <p>{sound.purpose ?? formatPurpose[sound.format] ?? "此创作中已注册的音色资源。"}</p>
                {(sound.managed || (exact && exact.ambiguous)) && <small>{sound.id} {sound.digest?.slice(0, 12)}</small>}
                {!!sound.aliases?.length && <small>曾用名 · {sound.aliases.join("、")}</small>}
                {sound.opcodeReport && <details className="opcode-report">
                  <summary>SFZ Opcode 兼容性报告 · {sound.opcodeReport.partial ? "部分支持" : "全部支持"}</summary>
                  {sound.opcodeReport.partial ? <>
                    <p>以下指令已忽略，播放效果可能与原音色不同。</p>
                    <ul>{Object.entries(sound.opcodeReport.ignored).map(([key, count]) =>
                      <li key={key}><code>{key}</code> × {count}</li>)}</ul>
                  </> : <p>没有忽略的 Opcode。</p>}
                </details>}
                {renaming?.id === sound.id && <form onSubmit={event => {
                  event.preventDefault();
                  void change(sound.id, () => window.desktop.renameSound(id, sound.id, renaming.name.trim()), "名称已更新。");
                }}>
                  <input autoFocus aria-label="音源显示名" maxLength={160} value={renaming.name}
                    onChange={event => rename({ id: sound.id, name: event.target.value })} />
                  <button disabled={!!busy || !renaming.name.trim()}>保存名称</button>
                  <button type="button" onClick={() => rename(undefined)}>取消</button>
                </form>}
                {sound.categories.length > 0 && <small>预设类别 · {sound.categories.slice(0, 6).join("、")}{sound.categories.length > 6 ? " 等" : ""}</small>}
                {sound.usedBy.length > 0 && <small>正在使用 · {sound.usedBy.join("、")}</small>}
                {sound.auditionUnavailable && <small>试听不可用 · {sound.auditionUnavailable}</small>}
                {audition === sound.id && <SoundAudition key={sound.id} taskId={id} soundId={sound.id} />}
                {confirm === sound.id && (
                  <div className="sound-delete-confirm">
                    <p>{sound.managed ? "从共享音源库移除，其他创作可能缺失此音源。保留原文件与托管副本。" : "从此创作移除音源。"}</p>
                    <button disabled={!!busy} onClick={() => setConfirm(undefined)}>取消</button>
                    <button className="settings-danger" disabled={!!busy} onClick={() =>
                      void change("remove", () => window.desktop.removeSound(id, sound.id), `已删除 ${sound.name}。`)}>确认删除</button>
                  </div>
                )}
              </div>
              <div className="sound-resource-actions">
              {auditionButton(sound)}
              {sound.managed && <>
                <button disabled={!!busy} onClick={() => rename({ id: sound.id, name: sound.name })}>改名</button>
                <button disabled={!!busy} onClick={() => void change(sound.id,
                  () => window.desktop.relinkSound(id, sound.id), "已校验内容并重连音源。")}>重连</button>
              </>}
              {sound.removable && confirm !== sound.id && (
                <button disabled={!!busy || !!sound.usedBy.length} title={sound.usedBy.length ? "请先为使用中的音轨更换音色" : undefined}
                  aria-label={`删除音源 ${sound.name}`} onClick={() => { setAudition(undefined); setConfirm(sound.id); }}>删除</button>
              )}
              </div>
            </section>
          ))}
          {!!formatNotes?.length && (
            <details className="sound-format-notes" open={words.length > 0 || undefined}>
              <summary>引擎格式与试听支持</summary>
              <ul>{formatNotes.map(sound => <li key={sound.id}><strong>{sound.format.toUpperCase()}</strong> · {sound.purpose}</li>)}</ul>
            </details>
          )}
        </>
      ) : (
        <>
          {catalogError && <p className="settings-error" role="alert">{catalogError}</p>}
          {!catalogRows && !catalogError && <p role="status">正在读取精选索引…</p>}
          {catalogRows?.length === 0 && <p>没有匹配的音源。</p>}
          {catalogRows?.map(sound => {
            const installed = local?.find(item => item.id === sound.id && item.origin === "catalog");
            const ready = installed?.availability === "available";
            return (
              <section className="resource-row sound-resource-card" key={sound.id}>
                <div>
                  <div className="settings-card-title"><strong>{sound.name}</strong>{ready && <span>已安装</span>}</div>
                  <small>{sound.category} · SF2 · {(sound.size / 1024 ** 2).toFixed(1)} MiB · {sound.license}</small>
                  <p>{sound.purpose}</p>
                  <button onClick={() => void window.desktop.openSoundSource(id, sound.id).catch(error => setError(String(error)))}>
                    来源与许可 · {sound.author}
                  </button>
                  {ready && audition === sound.id && <SoundAudition key={sound.id} taskId={id} soundId={sound.id} />}
                </div>
                <div className="sound-resource-actions">
                  {ready ? auditionButton(installed) : <button className="settings-primary" disabled={!!busy} onClick={() =>
                    void change(sound.id, () => window.desktop.installSound(id, sound.id), `${sound.name} 已配置，可在设置中试听。`)}>
                    {busy === sound.id ? "正在安装…" : installed ? "重新下载并配置" : "下载并配置"}
                  </button>}
                </div>
              </section>
            );
          })}
        </>
      )}
    </section>
  );
}
