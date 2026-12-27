import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { songFields, type SongMeta, type Summary } from "./desktop-types";
import { Icon } from "./ui-icon";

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

export function SongBar({ id, summary, title = "未命名曲目", disabled, frozen, refresh, openHistory }: {
  id: string; summary?: Summary; title?: string;
  disabled: boolean; frozen: boolean; refresh: () => void; openHistory: () => void;
}) {
  const [draft, edit] = useState<{ name: string; revision: number }>();
  const [panel, show] = useState(false);
  const [saving, setSaving] = useState(false);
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
  return <div className="song-controls window-bar">
    <div className="song-title">
      {draft ? <form onSubmit={e => { e.preventDefault(); void save(); }}>
        <input autoFocus aria-label="曲名" maxLength={256} value={draft.name} disabled={saving}
          onFocus={e => e.target.select()} onChange={e => edit({ ...draft, name: e.target.value })}
          onKeyDown={e => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.preventDefault(); edit(undefined); }
          }}/>
        <button disabled={blocked || !draft.name.trim()}>保存</button>
        <button type="button" disabled={saving} onClick={() => edit(undefined)}>取消</button>
      </form> : <button type="button" className="edit-song" aria-label="编辑曲名" disabled={blocked}
        title={frozen ? "全局冻结期间不能修改曲名" : title + " · 点击改名"}
        onClick={() => summary && edit({ name: title, revision: summary.revision })}>
        <span>{title}</span><Icon name="compose" size={14}/>
      </button>}
    </div>
    <button type="button" className="song-info-trigger" aria-haspopup="dialog" aria-expanded={panel} disabled={!summary}
      onClick={() => show(true)}>歌曲信息</button>
    <button type="button" className="version-history-trigger" aria-haspopup="dialog"
      aria-label="版本历史" title="版本历史" onClick={openHistory}>
      <Icon name="reset" size={16}/><span>版本历史</span>
    </button>
    {panel && createPortal(<SongInfo id={id} disabled={disabled} close={() => show(false)}/>, document.body)}
  </div>;
}

type ThreadItem = { id: string; title: string; archived?: boolean };
type ThreadAction = "archive" | "restore" | "delete";

export function ThreadMenu({ active, title, threads, disabled, projectArchived, pending, onSelect, onNew, onRename, onAction }: {
  active: string; title: string; threads: ThreadItem[]; disabled: boolean; projectArchived: boolean; pending: boolean;
  onSelect: (id: string) => void; onNew: () => void; onRename: (title: string) => void;
  onAction: (id: string, action: ThreadAction) => void;
}) {
  const [renameId, rename] = useState("");
  const menu = useRef<HTMLDetailsElement>(null);
  const selected = threads.find(t => t.id === active);
  function close() {
    if (menu.current) menu.current.open = false;
    menu.current?.querySelector("summary")?.focus();
  }
  function invoke(action: () => void) { close(); action(); }
  return <details className="thread-menu thread-picker" ref={menu} onToggle={e => {
    if (!e.currentTarget.open) rename("");
  }}>
    <summary aria-label={`切换对话 · ${title}`} title={title}>
      <span>{title}{selected?.archived && " · 已归档"}</span><Icon name="down" size={12}/>
    </summary>
    <div>
      <button type="button" disabled={disabled || projectArchived || pending} onClick={() => invoke(onNew)}>新建对话</button>
      <div className="thread-picker-list" aria-label="作品对话">
        {threads.map(thread => <button key={thread.id} type="button" disabled={disabled}
          aria-current={thread.id === active ? "page" : undefined}
          onClick={() => invoke(() => onSelect(thread.id))}>
          {thread.title}{thread.archived && " · 已归档"}
        </button>)}
      </div>
      {renameId === active ? <form onSubmit={event => {
        event.preventDefault();
        const name = String(new FormData(event.currentTarget).get("title")).trim();
        if (name && !disabled && !projectArchived) invoke(() => onRename(name));
      }}>
        <input name="title" autoFocus aria-label="对话名称" defaultValue={title} maxLength={100} required/>
        <button disabled={disabled || projectArchived}>保存名称</button>
      </form> : <button type="button" disabled={disabled || projectArchived} onClick={() => rename(active)}>重命名对话</button>}
      {selected?.archived ?
        <button type="button" disabled={disabled || projectArchived || pending}
          onClick={() => invoke(() => onAction(active, "restore"))}>恢复对话</button> :
        <button type="button" disabled={disabled || projectArchived || pending}
          onClick={() => invoke(() => onAction(active, "archive"))}>归档对话</button>}
      <button type="button" disabled={disabled || projectArchived || pending}
        onClick={() => invoke(() => onAction(active, "delete"))}>删除对话</button>
    </div>
  </details>;
}
