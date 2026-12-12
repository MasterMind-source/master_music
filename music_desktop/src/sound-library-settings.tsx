import { useEffect, useState } from "react";
import type { CatalogSound, LocalSound } from "./desktop-types";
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
  const [catalog, setCatalog] = useState<CatalogSound[]>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [confirm, setConfirm] = useState<string>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [audition, setAudition] = useState<string>();
  const [category, setCategory] = useState("");

  useEffect(() => {
    let active = true;
    window.desktop.sounds(id).then(result => {
      if (active) setLocal(result);
    }).catch(error => {
      if (active) setLoadError(String(error));
    });
    window.desktop.soundLibraryCatalog(id).then(result => {
      if (active) setCatalog(result);
    }).catch(error => {
      if (active) setCatalogError(String(error));
    });
    return () => { active = false; };
  }, [id]);

  async function change<T>(key: string, operation: () => Promise<T | null>, success: string | ((result: T) => string)) {
    if (busy) return;
    setBusy(key);
    setNotice("");
    setError("");
    setAudition(undefined);
    try {
      const result = await operation();
      if (result === null) return;
      setLocal(await window.desktop.sounds(id));
      setLoadError("");
      setNotice(typeof success === "string" ? success : success(result));
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy("");
      setConfirm(undefined);
    }
  }

  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = (...fields: string[]) => words.every(word => fields.join(" ").toLowerCase().includes(word));
  const localRows = local?.filter(sound => !sound.capabilityOnly);
  const matchingLocal = localRows?.filter(sound => matches(sound.name, sound.format, sound.purpose ?? "", origins[sound.origin], ...sound.categories, ...sound.usedBy));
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
        <div><h3>音源库</h3><p>在这里添加、试听和删除当前创作的音源。</p></div>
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
          })}>添加 SF2…</button>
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
          {loadError && <p className="settings-error" role="alert">{loadError}</p>}
          {!matchingLocal && !loadError && <p role="status">正在读取本地音源…</p>}
          {matchingLocal?.length === 0 && <p>{query.trim() ? "没有匹配的本地音源。" : "此创作还没有可列出的本地音源。"}</p>}
          {matchingLocal?.map(sound => (
            <section className="resource-row sound-resource-card" key={sound.id}>
              <div>
                <div className="settings-card-title"><strong>{sound.name}</strong><span>{origins[sound.origin]}</span></div>
                <small>{sound.format.toUpperCase()} · {sound.count} 个预设 · {availability[sound.availability] ?? sound.availability}</small>
                <p>{sound.purpose ?? formatPurpose[sound.format] ?? "此创作中已注册的音色资源。"}</p>
                {sound.categories.length > 0 && <small>预设类别 · {sound.categories.slice(0, 6).join("、")}{sound.categories.length > 6 ? " 等" : ""}</small>}
                {sound.usedBy.length > 0 && <small>正在使用 · {sound.usedBy.join("、")}</small>}
                {sound.auditionUnavailable && <small>试听不可用 · {sound.auditionUnavailable}</small>}
                {audition === sound.id && <SoundAudition key={sound.id} taskId={id} soundId={sound.id} />}
                {confirm === sound.id && (
                  <div className="sound-delete-confirm">
                    <p>{sound.origin === "imported" ? "从此创作删除音源副本。原文件会保留。" : "从此创作删除已下载的音源文件。"}</p>
                    <button disabled={!!busy} onClick={() => setConfirm(undefined)}>取消</button>
                    <button className="settings-danger" disabled={!!busy} onClick={() =>
                      void change("remove", () => window.desktop.removeSound(id, sound.id), `已删除 ${sound.name}。`)}>确认删除</button>
                  </div>
                )}
              </div>
              <div className="sound-resource-actions">
              {auditionButton(sound)}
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
