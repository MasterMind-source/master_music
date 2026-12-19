import { useEffect, useRef, useState } from "react";
import { songFields, type SongMeta, type Summary, type Theme } from "./desktop-types";
import { useTheme } from "./theme";
import { Icon } from "./ui-icon";

const themes: Record<Theme, string> = { light: "极简", dark: "深炭", eyecare: "暖纸", neon: "霓虹" };

export function ThemePicker() {
  const theme = useTheme();
  const popover = useRef<HTMLDivElement>(null);
  return <div className="theme-menu">
    <button type="button" className="window-pane-button theme-trigger" popoverTarget="theme-popover"
      aria-label={`外观主题：${themes[theme] ?? "极简"}`} title="切换外观主题">
      <span>{themes[theme] ?? "极简"}</span>
      <Icon name="down" size={11}/>
    </button>
    <div id="theme-popover" ref={popover} popover="auto" className="theme-picker" role="group" aria-label="外观主题">
      {(Object.keys(themes) as Theme[]).map(key =>
        <button key={key} type="button" data-palette={key} aria-pressed={theme === key}
          onClick={() => {
            popover.current?.hidePopover?.();
            void window.desktop.setTheme(key).catch(() => window.alert("主题未保存，请检查应用目录。"));
          }}>
          <span>{themes[key]}</span>
          {theme === key && <Icon name="check" size={13}/>}
        </button>)}
    </div>
  </div>;
}

function SongInfo({ id, close, disabled }: { id: string; close: () => void; disabled: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<SongMeta>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
    void window.desktop.getSongMeta(id).then(setData, e => setError(String(e)));
  }, [id]);
  async function save() {
    if (!data || saving || disabled) return;
    setSaving(true);
    try {
      await window.desktop.setSongMeta(id, Object.fromEntries(Object.entries(data).filter(([, v]) => v)));
      dialog.current?.close();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }
  return <dialog ref={dialog} className="song-info" aria-label="歌曲信息" onClose={close}
    onCancel={e => { if (saving) e.preventDefault(); }}>
    <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <h2>歌曲信息</h2>
      {data && (Object.keys(songFields) as (keyof SongMeta)[]).map(key => {
        const props = {
          name: key, value: data[key] ?? "", disabled: saving || disabled,
          onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
            setData({ ...data, [key]: e.target.value }),
        };
        return <label key={key}>{songFields[key]}
          {key === "comment" ? <textarea rows={4} {...props}/> : <input {...props}/>}
        </label>;
      })}
      {error && <output role="alert">{error}</output>}
      <footer>
        <small>保存在当前曲目 · 最多 32 KiB</small>
        <button type="button" disabled={saving} onClick={() => dialog.current?.close()}>取消</button>
        <button className="primary" disabled={disabled || saving || !data}>保存信息</button>
      </footer>
    </form>
  </dialog>;
}

export function SongBar({ id, summary, disabled, frozen, refresh }: {
  id: string; summary?: Summary; disabled: boolean; frozen: boolean; refresh: () => void;
}) {
  const [draft, edit] = useState<{ name: string; revision: number }>();
  const [panel, show] = useState(false);
  const [saving, setSaving] = useState(false);
  const title = summary?.name ?? "未命名曲目";
  const blocked = disabled || frozen || saving || !summary;
  async function save() {
    if (blocked || !draft?.name.trim()) return;
    const name = draft.name.trim();
    if (name === title) return edit(undefined);
    setSaving(true);
    try {
      await window.desktop.renameProject(id, name, draft.revision);
      edit(undefined);
    } catch (e) {
      window.alert(String(e).includes("locked_scope") ? "工程已冻结，解除全局锁定后可修改曲名。" :
        "曲名修改未确认，请核对当前工程后重试。\n" + String(e));
      edit(undefined);
    } finally {
      setSaving(false);
      refresh();
    }
  }
  return <>
    <div className="song-title">
      {draft ? <form onSubmit={e => { e.preventDefault(); void save(); }}>
        <input autoFocus aria-label="曲名" maxLength={256} value={draft.name} disabled={saving}
          onFocus={e => e.target.select()} onChange={e => edit({ ...draft, name: e.target.value })}
          onKeyDown={e => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); edit(undefined); }
          }}/>
        <button disabled={blocked || !draft.name.trim()}>保存</button>
        <button type="button" disabled={saving} onClick={() => edit(undefined)}>取消</button>
      </form> : <button className="edit-song" aria-label="编辑曲名" disabled={blocked}
        title={frozen ? "全局冻结期间不能修改曲名" : title + " · 点击改名"}
        onClick={() => summary && edit({ name: title, revision: summary.revision })}>
        <span>{title}</span><Icon name="compose" size={14}/>
      </button>}
    </div>
    <button className="window-pane-button" aria-haspopup="dialog" aria-expanded={panel} disabled={!summary}
      onClick={() => show(true)}>歌曲信息</button>
    {panel && <SongInfo id={id} disabled={disabled} close={() => show(false)}/>}
  </>;
}
