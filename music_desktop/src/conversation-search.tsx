import { useEffect, useRef, useState } from "react";
import { Icon } from "./ui-icon";
import { byLastAccess } from "./workspace-task";

type SearchThread = {
  id: string; title: string; projectId: string; lastAccessedAt: number; archived?: boolean;
  messages: string[]; replies?: Record<number, string>;
};
type SearchProject = { id: string; title: string; groupId: string; archived?: boolean };

export function ConversationSearch({ tasks, projects, groups, select, close }: {
  tasks: SearchThread[]; projects: SearchProject[]; groups: { id: string; title: string }[];
  select: (id: string) => void; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, search] = useState("");
  const [active, highlight] = useState(0);
  useEffect(() => { dialog.current?.showModal(); input.current?.focus(); }, []);
  const needle = query.trim().toLocaleLowerCase();
  const matches = byLastAccess(tasks).flatMap(thread => {
    const project = projects.find(p => p.id === thread.projectId);
    if (!project) return [];
    const group = groups.find(g => g.id === project.groupId);
    const archived = thread.archived || project.archived;
    const fields = [project.title, group?.title ?? "", thread.title, ...thread.messages, ...Object.values(thread.replies ?? {})];
    return fields.some(value => value.toLocaleLowerCase().includes(needle)) ? [{ thread, project, group, archived }] : [];
  });
  function open(thread: SearchThread) { close(); select(thread.id); }
  useEffect(() => { dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: "nearest" }); }, [active]);
  return <dialog ref={dialog} className="conversation-search" aria-label="搜索对话"
    onCancel={e => { e.preventDefault(); close(); }}
    onClick={e => {
      if (e.target !== dialog.current) return;
      const bounds = e.currentTarget.getBoundingClientRect();
      if (e.clientX < bounds.left || e.clientX > bounds.right || e.clientY < bounds.top || e.clientY > bounds.bottom) close();
    }}>
    <div className="search-head"><Icon name="search" size={20}/>
      <input ref={input} aria-label="搜索标题或消息" aria-controls="search-results" role="combobox" aria-expanded="true"
        aria-activedescendant={matches[active] ? "hit-" + matches[active].thread.id : undefined}
        value={query} placeholder="搜索作品、对话或消息…" onChange={e => { search(e.target.value); highlight(0); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || !matches.length) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            highlight(i => (i + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
          } else if (e.key === "Enter") {
            e.preventDefault();
            open((matches[active] ?? matches[0]).thread);
          }
        }}/>
      <button onClick={close} aria-label="关闭搜索"><kbd>Esc</kbd></button>
    </div>
    <small>{needle ? "搜索结果" : "最近对话"}</small>
    <div role="listbox" id="search-results">
      {matches.map(({ thread, project, group, archived }, index) =>
        <button key={thread.id} id={"hit-" + thread.id} role="option" aria-selected={index === active} onClick={() => open(thread)}>
          <Icon name="compose"/><span>{thread.title}</span>
          <small>{[group?.title, project.title, archived ? "已归档" : undefined].filter(Boolean).join(" · ")}</small>
        </button>)}
      {!matches.length && <p>没有找到匹配的对话</p>}
    </div>
  </dialog>;
}
