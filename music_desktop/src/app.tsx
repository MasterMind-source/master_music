import { Icon } from "./ui-icon";
import { ConversationSearch } from "./conversation-search";
import type { ModelPick, Skill, TurnPreferences } from "./composer-options";
import type { SettingsTab } from "./resource-settings";
import { ambiguousTracks, gainTarget } from "./chat-verification";
import { ModelSettings } from "./model-settings";
import { Arranger, colors } from "./arranger";
import { SoundBrowser } from "./sound-browser";
import type { Track, Summary, SyncState, ChatToolEvent } from "./desktop-types";
import type { ChatFailure, EditorSelection } from "./sync-types";
import { resolveReplyStyle } from "./reply-styles";
import { Markdown } from "./markdown";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./workbench.css";
import "./shell.css";

const logo = new URL(
  "../../music_agent_core/assets/master_music_logo.png",
  import.meta.url,
).href;

type Task = {
  id: string;
  title: string;
  messages: string[];
  replies?: Record<number, string>;
  synced?: Record<number, number>;
  draft: string;
  sentAt?: Record<number, number>;
  projectId: string;
  modelPick?: ModelPick;
  placeholder?: boolean;
  chatMode?: "edit"|"ask";
  archived?: boolean;
  pinned?: boolean;
  paused?: Record<number, true>;
  interrupted?: Record<number, true>;
  turnIds?: Record<number, string>;
  readOnlyTurns?: Record<number, true>;
  selections?: Record<number, EditorSelection>;
  queue?: QueuedMessage[];
  failures?: Record<number, ChatFailure>;
  resets?: number[];
  activity?: Record<number, Activity>;
};
type Activity = {
  stage?: string;
  corrections?: string[];
  durationMs: number;
  thinking: string;
  tools: ChatToolEvent[];
  progress?: string[];
};
type QueuedMessage = {
  preferences?: TurnPreferences;
  confirmSend?: boolean;
  steering?: boolean;
  readOnly?: boolean;
  selection?: EditorSelection;
  key: string;
  text: string;
  style: ReturnType<typeof resolveReplyStyle>;
};
type Project = { id: string; title: string; collapsed?: boolean };
const defaultProject = { id: "default", title: "我的音乐" };
const replyStyleKey = "music-reply-style";
const workspaceKey = "music-workspace";
function lastModel():ModelPick|undefined {
  try {return JSON.parse(localStorage.getItem("music-last-model")??"null")??undefined}catch{return undefined}
}
const emptyTask = (projectId = defaultProject.id): Task => ({
  id: crypto.randomUUID(),
  projectId,
  modelPick:lastModel(),
  title: "新创作",
  messages: [],
  draft: "",
});

type Workspace = { projects: Project[]; tasks: Task[]; active: string };

function loadWorkspace(): Workspace {
  const fallback: Workspace = {
    projects: [defaultProject],
    tasks: [{...emptyTask(),placeholder:true}],
    active: "",
  };
  try {
    const saved = JSON.parse(localStorage.getItem(workspaceKey) ?? "null");
    if (saved?.projects?.length && saved.tasks?.length)
      return { ...saved, tasks: (saved as Workspace).tasks.map(t => ({
        ...t, queue: t.queue?.map(item => ({
          ...item, confirmSend: true, steering: false,
          selection: item.selection ? { ...item.selection, verify: true } : undefined,
        })),
      })) };
    const legacy = JSON.parse(localStorage.getItem("music-tasks") ?? "null");
    if (
      Array.isArray(legacy) &&
      legacy.length &&
      legacy.every(
        (t) =>
          typeof t?.id === "string" &&
          typeof t.title === "string" &&
          typeof t.draft === "string" &&
          Array.isArray(t.messages) &&
          t.messages.every((m: unknown) => typeof m === "string"),
      )
    ) {
      return {
        ...fallback,
        tasks: legacy.map((t) => ({ ...t, projectId: defaultProject.id })),
      };
    }
  } catch {}
  return fallback;
}

function reconcileTurn(task: Task, state: SyncState): Task {
  let next = task;
  for (const [key, turnId] of Object.entries(task.turnIds ?? {})) {
    const index = Number(key);
    const outcome = turnId === state.lastCommittedTurnId ? state.lastTurnOutcome : undefined;
    if (outcome && turnId !== state.pendingSaveTurnId) {
      const { interrupted, failures, paused, replies } = next;
      if (!interrupted?.[index] && replies?.[index] === outcome.text &&
          !!paused?.[index] === (outcome.status === "aborted") &&
          JSON.stringify(failures?.[index]) === JSON.stringify(outcome.failure)) continue;
      next = { ...next, interrupted: { ...interrupted }, failures: { ...failures },
        paused: { ...paused }, replies: { ...replies, [index]: outcome.text } };
      if (outcome.activity) next.activity = { ...next.activity, [index]: {
        ...next.activity?.[index], durationMs: next.activity?.[index]?.durationMs ?? (outcome.activity.durationMs ?? 0),
        thinking: next.activity?.[index]?.thinking ?? "", tools: outcome.activity.tools, corrections: outcome.activity.corrections,
      } };
      delete next.interrupted![index];
      if (outcome.failure) next.failures![index] = outcome.failure;
      else delete next.failures![index];
      if (outcome.status === "aborted") next.paused![index] = true;
      else delete next.paused![index];
      continue;
    }
    if (turnId === state.pendingSaveTurnId) {
      if (next.failures?.[index]?.code !== "history_save_pending") {
        next = { ...next, interrupted: { ...next.interrupted }, failures: { ...next.failures, [index]: {
          code: "history_save_pending", retryable: false, message: "上轮工程操作可能已生效，请补存聊天记录。",
        } } };
        delete next.interrupted![index];
      }
      continue;
    }
    if (turnId === state.activeTurnId || task.replies?.[index] !== undefined || task.paused?.[index] ||
        task.interrupted?.[index] || task.failures?.[index]) continue;
    if (turnId === state.lastCommittedTurnId) {
      next = { ...next, replies: { ...next.replies, [index]: "" } };
    } else {
      next = { ...next, interrupted: { ...next.interrupted, [index]: true } };
    }
  }
  return next;
}

function ActivityDetails({
  activity,
  live,
}: {
  activity: Activity;
  live?: boolean;
}) {
  return (
    <div className={live ? "working-card" : "activity-summary"}>
      {live && (
        <div role="status">
          <i className="working-pulse" />
          {activity.stage ?? "正在读取工程"} · {(activity.durationMs / 1000).toFixed(1)}s
        </div>
      )}
      <details open={live || undefined}>
        <summary>
          {live
            ? "工作详情"
            : `用时 ${(activity.durationMs / 1000).toFixed(1)}秒`}
        </summary>
        {activity.thinking && (
          <details className="thinking-preview">
            <summary>思考过程</summary>
            <div>{activity.thinking}</div>
          </details>
        )}
        {activity.corrections?.map((s, i) => <p key={i}>本轮纠正 · {s}</p>)}
        {!!activity.progress?.length && (
          <ul className="activity-tools">
            {activity.progress.map((message, index) => <li key={index}>{message}</li>)}
          </ul>
        )}
        {activity.tools.length > 0 && (
          <ol className="activity-tools">
            {activity.tools.map((t) => (
              <li key={t.callId}>
                <span
                  className={
                    t.phase === "start" ? "working-spinner" : undefined
                  }
                  aria-label={
                    { start: "进行中", done: "完成", error: "失败" }[t.phase]
                  }
                >
                  {t.phase === "start" ? "◌" : t.phase === "done" ? "✓" : "✗"}
                </span>{" "}
                {t.label} {t.summary && <small>{t.summary}</small>}
                {t.errorCode && <small> · {t.errorCode}</small>}
                {t.durationMs !== undefined && (
                  <small> · {t.durationMs} ms</small>
                )}
              </li>
            ))}
          </ol>
        )}
      </details>
    </div>
  );
}

function App() {
  const [workspace, setWorkspace] = useState(loadWorkspace);
  const { tasks, projects, active } = workspace;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const modelSettings = useRef<{ open: (tab?:SettingsTab) => void }>(null);
  const effectiveModel = useRef<ModelPick | undefined>(undefined);
  const projectDialog = useRef<HTMLDialogElement>(null);
  const creating = useRef(false);
  const [projectName,nameProject] = useState("");
  const [ptc, setPtcState] = useState(() => localStorage.getItem("music-ptc") !== "false");
  function setPtc(enabled: boolean) {
    localStorage.setItem("music-ptc",String(enabled));
    setPtcState(enabled);
  }
  const [skills,setSkills] = useState<Skill[]>(()=>{
    try {const saved=JSON.parse(localStorage.getItem("music-skills")??"[]");return Array.isArray(saved)?saved:[]}catch{return []}
  });
  function saveSkills(next:Skill[]) {localStorage.setItem("music-skills",JSON.stringify(next));setSkills(next)}

  const [renaming, setRenaming] = useState("");
  const [copyFeedback, setCopyFeedback] = useState("");
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  function setTasks(update: (tasks: Task[]) => Task[]) {
    setWorkspace((w) => ({ ...w, tasks: update(w.tasks) }));
  }
  function setActive(id: string) {
    setWorkspace((w) => ({ ...w, active: id }));
  }
  const [nav, updateNav] = useState(() => {
    const preference = localStorage.getItem("music-sidebar-open");
    return preference === null ? innerWidth > 950 : preference === "true";
  });
  function setNav(value: boolean | ((previous: boolean) => boolean)) {
    updateNav(previous => {
      const next = typeof value === "function" ? value(previous) : value;
      localStorage.setItem("music-sidebar-open", String(next));
      return next;
    });
  }
  useEffect(() => {
    const wide = matchMedia("(min-width: 951px)");
    const adapt = () => { if (localStorage.getItem("music-sidebar-open") === null) updateNav(wide.matches) };
    wide.addEventListener("change", adapt);
    return () => wide.removeEventListener("change", adapt);
  }, []);
  useEffect(() => {
    const dismissMenus = (event: PointerEvent) => {
      for (const menu of document.querySelectorAll<HTMLDetailsElement>(".thread-menu[open]")) {
        if (event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
      }
    };
    document.addEventListener("pointerdown", dismissMenus);
    return () => document.removeEventListener("pointerdown", dismissMenus);
  }, []);
  const [tracks, setTracks] = useState(false);
  const [arranging, setArranging] = useState(() => localStorage.getItem("music-arranger-open")==="true" && innerWidth>=950);
  useEffect(()=>{try{localStorage.setItem("music-arranger-open",String(arranging))}catch{}},[arranging]);
  const [rebind, setRebind] = useState<Track>(),
    [paneWidth, resize] = useState(Math.round(innerWidth * 0.47)),
    [guidance, guide] = useState(""),
    [sync, setSync] = useState<SyncState>();
  useEffect(() => {
    try {
      localStorage.setItem(workspaceKey, JSON.stringify(workspace));
    } catch { guide("本机未能保存工作区，退出前请保留尚未发送的消息。"); }
  }, [workspace]);
  const [replyStyle, setReplyStyle] = useState(() => {
    try {
      return resolveReplyStyle(localStorage.getItem(replyStyleKey));
    } catch {
      return resolveReplyStyle(undefined);
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(replyStyleKey, replyStyle);
    } catch {}
  }, [replyStyle]);
  const [model, setModel] = useState(false);
  const [pendingByTask, setPendingByTask] = useState<Record<string, number>>(
    {},
  );
  const [deltaByTask, setDeltaByTask] = useState<Record<string, string>>({});
  const [activityByTask, setActivityByTask] = useState<
    Record<string, Activity>
  >({});
  const [unreadDoneByTask, setUnreadDoneByTask] = useState<
    Record<string, boolean>
  >({});
  function updateQueue(id: string, update: (items: QueuedMessage[]) => QueuedMessage[]) {
    setTasks(all => all.map(t => t.id === id ? { ...t, queue: update(t.queue ?? []) } : t));
  }
  const turns = useRef(
    new Map<
      string,
      Activity & {
        startedAt: number;
        text: string;
        cancellable: boolean;
        turnId: string;
        failure?: ChatFailure;
      }
    >(),
  );
  const detachedTurns = useRef(new Map<string, string>());
  function holdQueue(id: string) {
    updateQueue(id, items => items.map(item => ({ ...item, confirmSend: true })));
  }
  const editorSelection = useRef<EditorSelection | undefined>(undefined);
  const composer = useRef<HTMLTextAreaElement>(null);
  const shortcuts = useRef<HTMLDialogElement>(null);
  const [managing, setManaging] = useState(false);
  const locked = managing;
  const [elapsed, setElapsed] = useState(0);
  const [generation, bump] = useState(0);
  const task =
    tasks.find((t) => t.id === active) ??
    tasks.find((t) => !t.archived) ??
    tasks[0];
  const activeId = useRef(task.id);
  activeId.current = task.id;
  const pending = pendingByTask[task.id];
  const detachedTurn = detachedTurns.current.get(task.id);
  const delta = deltaByTask[task.id];
  const activity = activityByTask[task.id];
  const [searchOpen, setSearchOpen] = useState(false);
  const navigation=useRef({ids:[task.id],index:0});
  const [,redrawHistory]=useState(0);
  useEffect(()=>{
    const h=navigation.current;
    if(h.ids[h.index]!==task.id){h.ids.splice(h.index+1,Infinity,task.id);h.index=h.ids.length-1;redrawHistory(i=>i+1)}
  },[task.id]);
  function destination(direction:number){
    const h=navigation.current;let index=h.index+direction;
    while(index>=0&&index<h.ids.length){if(h.ids[index]!==task.id && tasks.some(t=>t.id===h.ids[index]))return index;index+=direction}
    return -1;
  }
  function navigate(direction:number){
    const h=navigation.current, i=destination(direction);if(i<0)return;h.index=i;setActive(h.ids[i])
  }
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        !event.isComposing &&
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        if (!document.querySelector("dialog[open]")) setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  useEffect(() => {
    setUnreadDoneByTask((all) => {
      if (!all[task.id]) return all;
      const { [task.id]: _, ...remaining } = all;
      return remaining;
    });
  }, [task.id]);
  useEffect(() => {
    const offDelta = window.desktop.onChatDelta((id, text, turnId) => {
      const turn = turns.current.get(id);
      if (turn?.turnId === turnId) {
        turn.text += text;
        const renderedText = turn.text;
        setDeltaByTask((all) => ({ ...all, [id]: renderedText }));
      }
    });
    const offThinking = window.desktop.onChatThinking((id, text, turnId) => {
      const current = turns.current.get(id);
      if (current?.turnId !== turnId) return;
      current.thinking += text;
      setActivityByTask((all) => ({ ...all, [id]: { ...current } }));
    });
    const offTool = window.desktop.onChatTool((id, event) => {
      const current = turns.current.get(id);
      if (!current || event.turnId && event.turnId !== current.turnId) return;
      const tools = current.tools.slice();
      const index = tools.findIndex((t) => t.callId === event.callId);
      if (index < 0) tools.push(event);
      else tools[index] = event;
      current.tools = tools;
      setActivityByTask((all) => ({ ...all, [id]: { ...current } }));
    });
    const offProgress = window.desktop.onChatProgress((id, turnId, event) => {
      const current = turns.current.get(id);
      if (current?.turnId !== turnId) return;
      if (event.type === "delta-reset") {
        current.text = current.text.slice(0, event.textLength);
        current.thinking = current.thinking.slice(0, event.thinkingLength);
        current.progress = [...(current.progress ?? []), "正在重新接收本次模型输出"];
        const renderedText = current.text;
        setDeltaByTask((all) => ({ ...all, [id]: renderedText }));
      } else if (event.type === "status") {
        current.progress = [...(current.progress ?? []), event.message];
      } else {
        current.failure = event.failure;
      }
      setActivityByTask((all) => ({ ...all, [id]: { ...current } }));
    });
    return () => {
      offProgress();
      offDelta();
      offThinking();
      offTool();
    };
  }, []);
  useEffect(() => {
    const started = pending ?? sync?.activeActivity?.startedAt;
    if (!started) return;
    const update = () => setElapsed(Date.now() - started);
    update();
    const timer = setInterval(update, 100);
    return () => clearInterval(timer);
  }, [pending, sync?.activeActivity?.startedAt]);
  const summaryOwner = useRef("");
  const [targetRequest, chooseTarget] = useState<{ id: string; text: string }>();
  const [summary, setSummary] = useState<Summary>();
  const [summaryError, setSummaryError] = useState("");
  const [selected, selectTrack] = useState<{
    id: string;
    track: string;
    click: number;
  }>();
  useEffect(() => {
    let live = true,
      received = false;
    setSync(undefined);
    guide("");
    setModel(false);
    setTracks(false);
    setRebind(undefined);
    const recover = (id: string, state: SyncState) => {
      if (turns.current.has(id)) return;
      const previous = detachedTurns.current.get(id);
      if (state.activeTurnId) detachedTurns.current.set(id, state.activeTurnId);
      else {
        detachedTurns.current.delete(id);
        if (previous && (state.lastCommittedTurnId !== previous || state.lastTurnOutcome?.failure))
          holdQueue(id);
      }
      setTasks(all => all.map(thread => thread.id === id ? reconcileTurn(thread, state) : thread));
    };
    const off = window.desktop.onSyncState((id, s) => {
      if (id === task.id) {
        received = true;
        setSync(s);
      }
      const running = turns.current.get(id);
      if (running && running.turnId === s.activeTurnId && s.activeActivity)
        running.corrections = s.activeActivity.corrections;
      recover(id, s);
    });
    window.desktop
      .syncState(task.id)
      .then((s) => {
        if (live && !received) {
          setSync(s);
          recover(task.id, s);
        }
      })
      .catch((e) => {
        if (live) guide(String(e));
      });
    return () => {
      live = false;
      off();
    };
  }, [task.id]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const unsubscribe = window.desktop.onTracksChanged((id) => {
      if (id !== task.id) return;
      if (workspaceRef.current.tasks.find(t=>t.id===id)?.placeholder) setTasks(all=>all.map(t=>t.id===id?{...t,placeholder:false}:t));
      clearTimeout(timer);
      timer = setTimeout(() => bump((n) => n + 1), 60);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [task.id]);
  useEffect(() => {
    let live = true;
    window.desktop
      .summary(task.id)
      .then((s) => {
        if (live) {
          summaryOwner.current = task.id;
          setSummary(s);
          setSummaryError("");
        }
      })
      .catch((e) => {
        if (live) {
          setSummary(undefined);
          setSummaryError(String(e));
        }
      });
    return () => {
      live = false;
    };
  }, [task.id, generation]);
  const [audioByTask, setAudioByTask] = useState<Record<string, string | null>>(
    {},
  );
  const commandAudio = audioByTask[task.id];
  useEffect(
    () =>
      window.desktop.onAudio((id, url) => {
        setAudioByTask((all) => ({ ...all, [id]: url }));
      }),
    [],
  );
  useEffect(() => {
    setSummary(undefined);
    setSummaryError("");
  }, [task.id]);
  const transcript = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  function scrollToBottom() {
    follow.current = true;
    setAwayFromBottom(false);
    if (transcript.current)
      transcript.current.scrollTop = transcript.current.scrollHeight;
  }
  useEffect(scrollToBottom, [task.id]);
  useEffect(() => {
    if (follow.current && transcript.current)
      transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [task.id, task.messages.length, task.replies, delta, activity]);
  function patch(update: Partial<Task>) {
    setTasks((all) =>
      all.map((t) => (t.id === task.id ? { ...t, ...update } : t)),
    );
  }
  function send(prompt = task.draft, priority = false, selection: EditorSelection | null = editorSelection.current ?? null, readOnly = task.chatMode==="ask") {
    const message = prompt.trim();
    if (!message || locked || task.archived) return;
    if (!pending && !detachedTurn && summaryOwner.current === task.id && !selection?.verify && !readOnly &&
        ambiguousTracks(message, summary?.tracks ?? []).length) {
      patch({ draft: message });
      chooseTarget({ id: task.id, text: message }); return;
    }
    chooseTarget(undefined);
    if (!message.startsWith("/") && !model) {
      guide("请先配置模型，再发送这条消息。");
      return;
    }
    guide("");
    setPopup(false);
    historyIndex.current = -1;
    scrollToBottom();
    const item = { key: crypto.randomUUID(), text: message, style: replyStyle, preferences:{ptc, model:effectiveModel.current, skills:skills.filter(s=>s.enabled).map(({name,body})=>({name,body}))}, readOnly, selection: selection ?? undefined };

    if (turns.current.has(task.id) || detachedTurn || task.queue?.length) {
      updateQueue(task.id, items => priority ? [item, ...items] : [...items, item]);
      patch({ draft: "" });
    } else {
      void runTurn(task, item, true);
    }
  }
  useEffect(() => {
    for (const thread of tasks) {
      const next = thread.queue?.find(item => !item.confirmSend && !item.steering);
      if (
        !next || thread.archived ||
        turns.current.has(thread.id) || detachedTurns.current.has(thread.id)
      )
        continue;
      void runTurn(thread, next, false);
    }
  }, [tasks, pendingByTask]);

  function pause(id: string, steer?: QueuedMessage) {
    const turn = turns.current.get(id);
    const turnId = turn?.cancellable ? turn.turnId : detachedTurns.current.get(id);
    if (!turnId) return;
    if (steer) {
      updateQueue(id, items => items.map(item => item.key === steer.key ? { ...item, confirmSend: true, steering: true } : item));
      const selection = steer.selection ? "\n发送本次纠正时的选区：" + JSON.stringify(steer.selection) : "";
      void window.desktop.steerChat(id, turnId, steer.text + selection)
        .then(() => removeQueued(id, steer.key)).catch(error => {
          updateQueue(id, items => items.map(item => item.key === steer.key ? { ...item, steering: false, confirmSend: true } : item));
          guide(String(error));
        });
      return;
    }
    holdQueue(id);
    void window.desktop.cancelChat(id, turnId).catch((error) => guide(String(error)));
  }
  function originalSelection(index: number) {
    const saved = task.selections?.[index];
    return saved ? { ...saved, verify: true } : null;
  }
  async function retrySave(index: number) {
    try {
      const outcome = await window.desktop.retryChatSave(task.id, task.turnIds![index]);
      setTasks(all => all.map(t => {
        if (t.id !== task.id) return t;
        const failures = { ...t.failures };
        if (outcome.failure) failures[index] = outcome.failure;
        else delete failures[index];
        return { ...t, failures, replies: { ...t.replies, [index]: outcome.text },
          paused: outcome.status === "aborted" ? { ...t.paused, [index]: true } : t.paused };
      }));
    } catch (error) { guide(String(error)); }
  }
  function continueTurn(index: number) {
    const request = task.messages[index];
    const excerpt =
      index < contextStart ? task.replies?.[index]?.slice(-1200) : undefined;
    send(
      "请基于当前工程状态继续上一项工作。先核对已完成的改动，再处理剩余部分。" +
        (request ? "\n原请求：" + request.slice(0, 600) : "") +
        (excerpt ? "\n此前回复节选：" + excerpt : ""),
      true, originalSelection(index), task.readOnlyTurns?.[index],
    );
  }
  function removeQueued(id: string, key: string) {
    updateQueue(id, items => items.filter(item => item.key !== key));
  }
  async function runTurn(
    thread: Task,
    item: QueuedMessage,
    clearDraft: boolean,
  ) {
    const { id } = thread;
    const { text: message, style } = item;
    const index = thread.messages.length;
    const startedAt = Date.now();
    const running = {
      startedAt,
      turnId: item.key,
      failure: undefined as ChatFailure | undefined,
      corrections: [] as string[],
      progress: message === "/compact" ? ["正在压缩上下文"] : [] as string[],
      text: "",
      cancellable: !message.startsWith("/"),
      durationMs: 0,
      thinking: "",
      tools: [] as ChatToolEvent[],
    };
    turns.current.set(id, running);
    setPendingByTask((all) => ({ ...all, [id]: startedAt }));
    setActivityByTask((all) => ({ ...all, [id]: running }));
    const append = (all: Task[]) => all.map((t) => t.id === id ? {
      ...t,
      placeholder: false,
      modelPick:t.modelPick ?? item.preferences?.model,
      title: index || t.title !== "新创作" ? t.title : message.slice(0, 22),
      messages: [...t.messages, message],
      queue: t.queue?.filter(q => q.key !== item.key),
      selections: item.selection ? { ...t.selections, [index]: item.selection } : t.selections,
      sentAt: { ...t.sentAt, [index]: startedAt },
      readOnlyTurns: item.readOnly ? { ...t.readOnlyTurns, [index]: true as const } : t.readOnlyTurns,
      turnIds: running.cancellable ? { ...t.turnIds, [index]: running.turnId } : t.turnIds,
      draft: clearDraft ? "" : t.draft,
    } : t);
    if (running.cancellable) {
      // Save the renderer's turn ID before the backend can commit it.
      const state = { ...workspaceRef.current, tasks: append(workspaceRef.current.tasks) };
      workspaceRef.current = state;
      try { localStorage.setItem(workspaceKey, JSON.stringify(state)); } catch {}
    }
    setTasks(append);
    try {
      if (message.startsWith("/")) {
        save(message === "/compact" ? await window.desktop.compactChat(id,item.preferences?.model) : await window.desktop.command(id, message));
      } else {
        const beforeState = window.desktop.syncState(id).catch(() => undefined);
        const reply = await window.desktop.chat(id, message, style, running.turnId, item.selection, item.readOnly, item.preferences);
        if (typeof reply !== "string") {
          if ("failure" in reply) {
            holdQueue(id);
            save(reply.text ?? running.text, 0, false, reply.failure);
            return;
          }
          save(running.text, 0, true);
          if (reply.historyError && activeId.current === id)
            guide(reply.historyError);
          return;
        }

        const before = await beforeState;
        const after = await window.desktop.syncState(id).catch(() => undefined);
        const synced =
          after && before
            ? before.pendingManualEdits.filter(
                (x) => !after.pendingManualEdits.some((y) => y.seq === x.seq),
              ).length
            : 0;
        save(reply, synced);
      }
    } catch (e) {
      holdQueue(id);
      if (running.cancellable) {
        save(running.text, 0, false, running.failure ?? {
          code: "chat_failed", message: e instanceof Error ? e.message : String(e), retryable: true,
        });
      } else save(String(e));
    } finally {
      turns.current.delete(id);
      setPendingByTask(({ [id]: _, ...all }) => all);
      setActivityByTask(({ [id]: _, ...all }) => all);
      setDeltaByTask(({ [id]: _, ...all }) => all);
      if (activeId.current === id) bump((n) => n + 1);
      else setUnreadDoneByTask((all) => ({ ...all, [id]: true }));
    }
    function save(reply: string, synced = 0, paused = false, failure?: ChatFailure) {
      const { thinking, tools } = running;
      const activity = {
        corrections: running.corrections,
        thinking,
        progress: running.progress,
        tools: paused
          ? tools.filter((event) => event.phase !== "start")
          : tools,
        durationMs: Date.now() - startedAt,
      };
      setTasks((all) =>
        all.map((t) =>
          t.id === id
            ? {
                ...t,
                activity: { ...t.activity, [index]: activity },
                synced: { ...t.synced, [index]: synced },
                replies: { ...t.replies, [index]: reply },
                paused: paused ? { ...t.paused, [index]: true } : t.paused,
                failures: failure ? { ...t.failures, [index]: failure } : t.failures,
              }
            : t,
        ),
      );
    }
  }
  const [popup, setPopup] = useState(false),
    [commandIndex, setIndex] = useState(0),
    activeOption = useRef<HTMLButtonElement>(null),
    historyIndex = useRef(-1),
    original = useRef("");
  const commands = [
    ["/read", "分析参考音频"],
    ["/learn-audio", "提取风格与曲式"],
    ["/imitate", "参考音频进行编曲"],
    ["/transcribe", "将音频转录为 MIDI"],
    ["/restyle", "按新风格重编曲"],
    ["/fuse", "融合多种风格"],
    ["/tracks", "查看音轨与音色"],
    ["/play", "试听工程或指定小节"],
    ["/stop", "停止试听"],
    ["/pack", "查看和切换音色包"],
    ["/export", "导出 WAV、MIDI 或分轨"],
    ["/compact", "压缩对话上下文"],
    ["/help", "列出可用命令"],
  ].filter(([command]) => command.startsWith(task.draft));
  const activeCommand = commands[commandIndex]?.[0] ?? commands[0]?.[0];
  const menu = popup && task.draft.startsWith("/") && commands.length > 0;
  useEffect(() => {
    if (menu) activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [menu, activeCommand]);
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented)
        return;
      if(event.altKey && !document.querySelector("dialog[open]") && ["ArrowLeft","ArrowRight"].includes(event.key)){event.preventDefault();navigate(event.key==="ArrowLeft"?-1:1);return}
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !document.querySelector("dialog[open]")) {
        if(event.key.toLowerCase()==="b" && !event.shiftKey){event.preventDefault();setNav(open=>!open);return}
        if(event.ctrlKey && event.shiftKey && event.key.toLowerCase()==="m"){event.preventDefault();document.querySelector<HTMLElement>(".model-trigger")?.click();return}
        if((event.key.toLowerCase()==="n" && !event.shiftKey) || event.shiftKey && event.key.toLowerCase()==="o"){event.preventDefault();void newChat(task.projectId);return}
        if(event.key===","){event.preventDefault();modelSettings.current?.open("general");return}
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "/") {
        if (document.querySelector("dialog[open], .sound-browser")) return;
        event.preventDefault();
        shortcuts.current?.showModal();
      }
      if (
        event.key !== "Escape" ||
        document.querySelector("dialog[open], .sound-browser, [data-daw-menu], select:open, :popover-open")
      )
        return;
      const openMenus =
        document.querySelectorAll<HTMLDetailsElement>(".thread-menu[open]");
      if (openMenus.length) {
        openMenus.forEach((menu) => {
          menu.open = false;
        });
        event.preventDefault();
        return;
      }
      const target =
        event.target instanceof Element ? event.target : document.activeElement;
      if (target !== document.body && !target?.closest(".work")) return;
      const running = turns.current.get(task.id);
      if (!running?.cancellable && !detachedTurns.current.get(task.id)) return;
      // DAW and composer listeners can consume Escape on the same dispatch.
      setTimeout(() => {
        if (
          !event.defaultPrevented &&
          activeId.current === task.id &&
          turns.current.get(task.id) === running
        )
          pause(task.id);
      }, 0);
    };
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [task.id]);
  const contextStart = task.resets?.at(-1) ?? 0;
  const latestReply = task.messages.reduce(
    (latest, _, i) =>
      task.paused?.[i] || task.replies?.[i] !== undefined ? i : latest,
    -1,
  );
  function resetContext() {
    void window.desktop
      .resetChat(task.id)
      .then(() => {
        patch({
          resets: [...new Set([...(task.resets ?? []), task.messages.length])],
        });
      })
      .catch((error) => guide(String(error)));
  }
  function chooseCommand(c: string) {
    patch({ draft: c + " " });
    setPopup(false);
    document.querySelector("textarea")?.focus();
  }
  function add() {
    setRebind(undefined);
    setTracks(true);
    setArranging(true);
  }
  function addThread(projectId: string, created = emptyTask(projectId)) {
    setWorkspace((w) => ({
      projects: w.projects.map((p) =>
        p.id === projectId ? { ...p, collapsed: false } : p,
      ),
      tasks: [...w.tasks, created],
      active: created.id,
    }));
  }
  function focusComposer() {requestAnimationFrame(()=>composer.current?.focus())}
  async function newChat(projectId:string) {
    if (creating.current) return;
    creating.current=true;
    try {
      const existing=workspaceRef.current.tasks.find(t=>t.projectId===projectId && t.placeholder && !t.messages.length && !t.draft && !t.archived);
      if(existing) {
        setWorkspace(w=>({...w,active:existing.id,projects:w.projects.map(p=>p.id===projectId?{...p,collapsed:false}:p)}));
      } else {
        const draft=emptyTask(projectId);draft.placeholder=true;
        if(projectId.startsWith("folder-")) draft.id=await window.desktop.newFolderChat(task.id,projectId);
        addThread(projectId,draft);
      }
      setSearchOpen(false);focusComposer();
    }catch(e){guide(String(e))}finally{creating.current=false}
  }
  async function createProject(fromFolder=false) {
    if(creating.current)return;
    creating.current=true;
    try {
      const project=fromFolder ? await window.desktop.pickProjectFolder(task.id) : {id:crypto.randomUUID(),title:projectName.trim()};
      if(!project?.title)return;
      const prior=workspaceRef.current.tasks.find(t=>t.projectId===project.id && !t.archived);
      const created=emptyTask(project.id);created.placeholder=true;
      if(!prior && fromFolder)created.id=await window.desktop.newFolderChat(task.id,project.id);
      setWorkspace(w=>({
        projects:w.projects.some(p=>p.id===project.id)?w.projects.map(p=>p.id===project.id?{...p,collapsed:false}:p):[...w.projects,project],
        tasks:prior?w.tasks:[...w.tasks,created],active:prior?.id??created.id
      }));
      projectDialog.current?.close();setSearchOpen(false);focusComposer();
    } catch(e){window.alert(String(e))}finally{creating.current=false}
  }
  function renameField(
    id: string,
    name: string,
    rename: (value: string) => void,
  ) {
    return (
      <form
        className="sidebar-rename"
        onSubmit={(e) => {
          e.preventDefault();
          const value = String(
            new FormData(e.currentTarget).get("name"),
          ).trim();
          if (value) rename(value);
          setRenaming("");
        }}
      >
        <input
          name="name"
          aria-label="新名称"
          defaultValue={name}
          autoFocus
          maxLength={100}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing)
              setRenaming("");
          }}
        />
        <button>保存名称</button>
      </form>
    );
  }
  function changeThread(
    thread: Task,
    action: "archive" | "restore" | "delete",
  ) {
    setWorkspace((w) => {
      const tasks =
        action === "delete"
          ? w.tasks.filter((t) => t.id !== thread.id)
          : w.tasks.map((t) =>
              t.id === thread.id ? { ...t, placeholder:false, archived: action === "archive" } : t,
            );
      if (action === "restore")
        return {
          ...w,
          tasks,
          projects: w.projects.map((p) =>
            p.id === thread.projectId ? { ...p, collapsed: false } : p,
          ),
        };
      if (task.id !== thread.id) return { ...w, tasks };
      const next =
        tasks.find((t) => !t.archived && t.projectId === thread.projectId) ??
        tasks.find((t) => !t.archived);
      if (next)
        return {
          ...w,
          tasks,
          active: next.id,
          projects: w.projects.map((p) =>
            p.id === next.projectId ? { ...p, collapsed: false } : p,
          ),
        };
      const created = emptyTask(thread.projectId.startsWith("folder-") ? defaultProject.id : thread.projectId);
      return {
        ...w,
        tasks: [...tasks, created],
        active: created.id,
        projects: w.projects.map((p) =>
          p.id === created.projectId ? { ...p, collapsed: false } : p,
        ),
      };
    });
  }
  function threadRow(thread: Task) {
    return (
      <div className="thread-row" key={thread.id}>
        {renaming === thread.id ? (
          renameField(thread.id, thread.title, (title) =>
            setTasks((all) =>
              all.map((t) => (t.id === thread.id ? { ...t, title, placeholder:false } : t)),
            ),
          )
        ) : (
          <button
            className="task-link"
            aria-current={task.id === thread.id ? "page" : undefined}
            disabled={locked}
            onClick={() => setActive(thread.id)}
          >
            {thread.pinned && (
              <span className="pin-mark" aria-label="已置顶">
                <Icon name="pin" size={12}/>
              </span>
            )}
            {thread.title}
            {task.id !== thread.id &&
              (pendingByTask[thread.id] ? (
                <i className="working-pulse" aria-label="生成中" />
              ) : (
                unreadDoneByTask[thread.id] && (
                  <i className="unread-dot" aria-label="有新回复" />
                )
              ))}
          </button>
        )}
        <details className="thread-menu">
          <summary aria-label={thread.title + " 对话操作"}><Icon name="more" size={16}/></summary>
          <div
            onClick={(e) => {
              e.currentTarget.closest("details")!.open = false;
            }}
          >
            {thread.archived ? (
              <button
                disabled={locked}
                onClick={() => changeThread(thread, "restore")}
              >
                恢复
              </button>
            ) : (
              <>
                <button
                  disabled={locked}
                  onClick={() =>
                    setTasks((all) =>
                      all.map((t) =>
                        t.id === thread.id ? { ...t, placeholder:false, pinned: !t.pinned } : t,
                      ),
                    )
                  }
                >
                  {thread.pinned ? "取消置顶" : "置顶"}
                </button>
                <button
                  disabled={
                    locked ||
                    !!pendingByTask[thread.id] ||
                    !!thread.queue?.length
                  }
                  onClick={async () => {
                    setManaging(true);
                    try {
                      const fork = await window.desktop.forkThread(thread.id);
                      addThread(thread.projectId, {
                        ...thread,
                        ...fork,
                        title: thread.title + " · 分支",
                        draft: "",
                        pinned: false,
                      });
                    } catch (error) {
                      window.alert(String(error));
                    } finally {
                      setManaging(false);
                    }
                  }}
                >
                  派生分支
                </button>
                <button
                  disabled={locked}
                  onClick={() => setRenaming(thread.id)}
                >
                  重命名对话
                </button>
                <button
                  disabled={locked}
                  onClick={() => changeThread(thread, "archive")}
                >
                  归档
                </button>
              </>
            )}
            <button
              disabled={
                locked ||
                !!pendingByTask[thread.id] ||
                !!thread.queue?.length
              }
              onClick={async () => {
                if (
                  !window.confirm(`永久删除「${thread.title}」及其本地工程？`)
                )
                  return;
                setManaging(true);
                try {
                  await window.desktop.deleteThread(thread.id);
                  changeThread(thread, "delete");
                } catch (e) {
                  window.alert(String(e));
                } finally {
                  setManaging(false);
                }
              }}
            >
              {thread.archived ? "永久删除" : "删除对话"}
            </button>
          </div>
        </details>
      </div>
    );
  }
  const modelControls = <ModelSettings key={task.id} settingsRef={modelSettings} id={task.id} archived={!!task.archived}
    pick={task.modelPick} choose={modelPick=>{patch({modelPick});try{localStorage.setItem("music-last-model",JSON.stringify(modelPick))}catch{}}} effective={p=>{effectiveModel.current=p}}
    onChanged={ready=>{setModel(ready);if(ready)guide("")}}
    prefs={{ptc,setPtc,skills,saveSkills,style:replyStyle,setStyle:setReplyStyle,browse:add}}/>;
  return (
    <main className="desktop-shell">
      {searchOpen && <ConversationSearch tasks={tasks} projects={projects} select={setActive} close={()=>setSearchOpen(false)}/>}
      <header className="window-bar"><button aria-label="后退" title="后退" disabled={destination(-1)<0} onClick={()=>navigate(-1)}><Icon name="back"/></button>
        <button aria-label="前进" title="前进" disabled={destination(1)<0} onClick={()=>navigate(1)}><Icon name="forward"/></button>
        <button title="项目导航" aria-label="展开或收起侧栏" aria-expanded={nav} onClick={()=>setNav(!nav)}><Icon name="panels"/></button>
        <span className="window-location">{projects.find(p=>p.id===task.projectId)?.title}</span>
        <button title="编曲时间线" aria-label="展开或收起编曲台" aria-expanded={arranging} onClick={()=>setArranging(!arranging)}><Icon name="arrange"/></button>
      </header>
      {task.archived && modelControls}
      <dialog className="new-project-dialog" aria-label="新建项目" ref={projectDialog}>
        <form onSubmit={e=>{e.preventDefault();void createProject()}}>
          <h2>新建项目</h2><p>把相关的创作对话放在同一个项目中。</p>
          <label>项目名称<input autoFocus maxLength={100} placeholder="例如：冬日组曲" value={projectName} onChange={e=>nameProject(e.target.value)}/></label>
          <button type="button" onClick={()=>void createProject(true)}>选择项目文件夹…</button>
          <footer><button type="button" onClick={()=>projectDialog.current?.close()}>取消</button>
          <button className="primary" disabled={!projectName.trim()}>创建项目</button></footer>
        </form>
      </dialog>
      <dialog
        ref={shortcuts}
        className="shortcuts-dialog"
        aria-labelledby="shortcuts-title"
      >
        <h2 id="shortcuts-title">键盘快捷键</h2>
        <h3>对话</h3>
        <dl>
          <dt>
            <kbd>Enter</kbd> / <kbd>Shift+Enter</kbd>
          </dt>
          <dd>发送 / 换行</dd>
          <dt>
            <kbd>Esc</kbd>
          </dt>
          <dd>暂停生成</dd>
          <dt>
            <kbd>Ctrl/⌘+K</kbd>
          </dt>
          <dd>搜索对话</dd>
          <dt><kbd>Ctrl/⌘+N</kbd></dt><dd>新建对话</dd>
          <dt><kbd>Ctrl/⌘+B</kbd></dt><dd>展开或收起侧栏</dd>
          <dt><kbd>Alt+← / →</kbd></dt><dd>返回上一个或前往下一个对话</dd>
          <dt><kbd>Ctrl/⌘+,</kbd></dt><dd>设置</dd>
          <dt>
            <kbd>Ctrl/⌘+/</kbd>
          </dt>
          <dd>快捷键</dd>
        </dl>
        <h3>编曲与钢琴卷帘</h3>
        <dl>
          <dt>
            <kbd>Space</kbd>
          </dt>
          <dd>播放 / 停止</dd>
          <dt>
            <kbd>V</kbd> / <kbd>B</kbd>
          </dt>
          <dd>选择 / 铅笔</dd>
          <dt>
            <kbd>Ctrl/⌘+D</kbd>
          </dt>
          <dd>复制片段 / 音符</dd>
          <dt>
            <kbd>Ctrl/⌘+Z</kbd> / <kbd>+Shift</kbd>
          </dt>
          <dd>撤销 / 重做</dd>
          <dt>
            <kbd>Delete</kbd>
          </dt>
          <dd>删除选中项</dd>
        </dl>
        <form method="dialog">
          <button autoFocus>关闭</button>
        </form>
      </dialog>
      <aside className="rail">
        <button title="对话" aria-label="对话主页" aria-pressed={!tracks} onClick={()=>{setNav(true);setTracks(false);composer.current?.focus()}}><Icon name="home" size={19}/></button>
        <button title="技能" aria-label="管理创作技能" onClick={()=>modelSettings.current?.open("skills")}><Icon name="layers" size={19}/></button>
        <button
          title="声音浏览器"
          aria-expanded={tracks}
          onClick={() => {
            if (tracks) setTracks(false);
            else add();
          }}
        >
          <Icon name="sound" size={18}/>
        </button>
        <button
          title="设置" aria-label="设置"
          onClick={()=>modelSettings.current?.open("general")}
        >
          <Icon name="settings" size={19}/>
        </button>
        <button
          title="键盘快捷键"
          aria-label="键盘快捷键"
          onClick={() => shortcuts.current?.showModal()}
        >
          <Icon name="help" size={18}/>
        </button>
        <img className="pixel-logo rail-logo" src={logo} alt="Master Music" />
      </aside>
      {nav && (
        <nav>
          <strong className="brand">
            <img className="pixel-logo" src={logo} alt="" />
            Master Music
            <button
              className="thread-search-toggle"
              aria-label="搜索对话"
              title="搜索对话 (Ctrl/⌘+K)"
              aria-expanded={searchOpen}
              onClick={() => setSearchOpen(true)}
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.6 4.6"/></svg>
            </button>
          </strong>
          <button className="new-chat-action" disabled={locked} title="新建对话 (Ctrl/⌘+N)" onClick={()=>void newChat(task.projectId)}><Icon name="compose"/>新建对话</button>
          <div className="projects-label"><span>项目</span><button title="新建项目" aria-label="新建项目" disabled={locked} onClick={()=>{nameProject("");projectDialog.current?.showModal()}}><Icon name="plus" size={15}/></button>
          <details className="thread-menu"><summary aria-label="更多项目操作"><Icon name="more" size={15}/></summary><div>
          <button
            disabled={locked}
            onClick={async () => {
              try {
                document.querySelector<HTMLDetailsElement>(".projects-label details")!.open=false;
                setManaging(true);
                const imported = await window.desktop.importProject(task.id);
                if (imported)
                  addThread(task.projectId, {
                    ...emptyTask(task.projectId),
                    ...imported,
                  });
              } catch (e) {
                window.alert(String(e));
              } finally {
                setManaging(false);
              }
            }}
          >
            导入工程副本
          </button>
          </div></details></div>
          {tasks.some(t=>t.pinned&&!t.archived) && <section className="pinned-list"><small>已置顶</small>{tasks.filter(t=>t.pinned&&!t.archived).map(threadRow)}</section>}
          <div className="project-list">
                {projects.map((project) => (
                  <section key={project.id} className="project-folder">
                    <div className="project-heading">
                      {renaming === project.id ? (
                        renameField(project.id, project.title, (title) =>
                          setWorkspace((w) => ({
                            ...w,
                            projects: w.projects.map((p) =>
                              p.id === project.id ? { ...p, title } : p,
                            ),
                          })),
                        )
                      ) : (
                        <button
                          aria-expanded={!project.collapsed}
                          onClick={() =>
                            setWorkspace((w) => ({
                              ...w,
                              projects: w.projects.map((p) =>
                                p.id === project.id
                                  ? { ...p, collapsed: !p.collapsed }
                                  : p,
                              ),
                            }))
                          }
                        >
                          <Icon name="folder" size={16}/> {project.title}
                        </button>
                      )}
                      <button
                        title="新建对话"
                        disabled={locked}
                        onClick={() => void newChat(project.id)}
                      >
                        <Icon name="compose" size={14}/>
                      </button>
                      <details className="thread-menu folder-menu"><summary aria-label={project.title+" 项目操作"}><Icon name="more" size={14}/></summary>
                        <div onClick={e=>{e.currentTarget.closest("details")!.open=false}}>
                          <button disabled={locked} onClick={()=>void newChat(project.id)}>在此项目新建对话</button>
                          <button disabled={locked} onClick={()=>setRenaming(project.id)}>重命名项目</button>
                        </div></details>
                    </div>
                    {!project.collapsed &&
                      tasks
                        .filter(
                          (t) => t.projectId === project.id && !t.archived && !t.pinned && (!t.placeholder || t.id===task.id || !!t.draft),
                        )
                        .map(threadRow)}
                  </section>
                ))}
                <details>
                  <summary>
                    已归档对话 ({tasks.filter((t) => t.archived).length})
                  </summary>
                  {tasks.filter((t) => t.archived).map(threadRow)}
                </details>
          </div>
          <div className="track-heading" hidden={!arranging}>
            <small>当前音轨 · {summary?.tracks.length ?? "…"}</small>
            <button title="手动添加音轨" onClick={add}>
              ＋
            </button>
          </div>
          <div className="sidebar-tracks" hidden={!arranging}>
            {summaryError ? (
              <small role="status">无法读取音轨</small>
            ) : summary?.tracks.length === 0 ? (
              <small>尚无音轨，点 ＋ 开始</small>
            ) : (
              summary?.tracks.map((t, i) => (
                <button
                  key={t.track_id}
                  title={t.name}
                  aria-pressed={
                    arranging &&
                    selected?.id === task.id &&
                    selected.track === t.track_id
                  }
                  onClick={() => {
                    selectTrack({
                      id: task.id,
                      track: t.track_id,
                      click: Date.now(),
                    });
                    setArranging(true);
                  }}
                >
                  <i
                    className="track-dot"
                    style={{ background: colors[i % colors.length] }}
                  />
                  {t.name}
                  <small>
                    {t.mix.mute ? "静音" : t.mix.solo ? "独奏" : ""}
                  </small>
                </button>
              ))
            )}
          </div>
        </nav>
      )}
      <section className={"work" + (!task.messages.length && !task.archived ? " new-conversation" : "")}>
        <header>
          <span className="thread-title"><Icon name="folder" size={15}/>
            {task.messages.length===0&&task.title==="新创作"?"新对话":task.title}
            {task.archived && " · 已归档"}
          </span>
          <small>
            {summary &&
              "r" +
                Math.max(sync?.revision ?? 0, summary.revision) +
                " · " +
                summary.timeline.bpm +
                " BPM · " +
                summary.timeline.numerator +
                "/" +
                summary.timeline.denominator +
                " · " +
                summary.tracks.length +
                " 轨"}
          </small>
          {sync?.contextUsage && (
            <small
              aria-label={"上下文 " + Math.round(sync.contextUsage.percent) + "%"}
              title={[
                (sync.contextUsage.measuredTokens ?? Math.round(
                  sync.contextUsage.estimatedTokens * (sync.contextUsage.calibration ?? 1)
                )).toLocaleString() +
                  " / " + sync.contextUsage.contextWindow.toLocaleString() + " tokens",
                sync.contextUsage.measuredTokens === undefined ? "估算输入" : "实测输入",
                "已压缩 " + sync.contextUsage.compactedCount + " 次",
                sync.contextUsage.lastCompactedAt
                  ? "最近压缩 " + new Date(sync.contextUsage.lastCompactedAt).toLocaleString()
                  : "",
              ].filter(Boolean).join(" · ")}
            >
              上下文 {Math.round(sync.contextUsage.percent)}%
            </small>
          )}

          <details className="thread-menu chat-menu" hidden={!task.messages.length}>
            <summary aria-label="聊天操作"><Icon name="more" size={16}/></summary>
            <div>
              <button
                disabled={locked || !!pending || !!task.queue?.length || task.archived}
                onClick={(event) => {
                  event.currentTarget.closest("details")!.open = false;
                  send("/compact");
                }}
              >
                压缩上下文
              </button>
              <button
                disabled={
                  locked ||
                  !!pending ||
                  !!task.queue?.length ||
                  task.archived
                }
                onClick={(event) => {
                  event.currentTarget.closest("details")!.open = false;
                  resetContext();
                }}
              >
                新开上下文
              </button>
            </div>
          </details>
        </header>
        {!!sync?.pendingManualEdits.length && (
          <small className="sync-badge">
            待同步 {sync.pendingManualEdits.length} 项手动修改
          </small>
        )}
        {commandAudio && (
          <audio aria-label="命令试听" controls autoPlay src={commandAudio} />
        )}
        <article
          ref={transcript}
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current =
              el.scrollHeight - el.clientHeight - el.scrollTop < 32;
            setAwayFromBottom(!follow.current);
          }}
          aria-label="创作记录"
        >
          {task.messages.length === 0 ? (
            <div className="empty">
              <div className="hero-badge">
                <img
                  className="pixel-logo hero-logo"
                  src={logo}
                  alt="Master Music"
                />
              </div>
              <h1>我们来创作点什么？</h1>

            </div>
          ) : (
            task.messages.map((m, i) => (
              <div key={i}>
                {task.resets?.includes(i) && (
                  <div className="context-divider" role="separator">
                    新开上下文
                  </div>
                )}
                <div className="user-turn">
                  <small>
                    你
                    {task.sentAt?.[i] &&
                      ` · ${new Date(task.sentAt[i]).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}`}
                  </small>
                  <p>{m}</p>
                  <div className="reply-actions">
                    <button
                      onClick={() =>
                        void navigator.clipboard
                          .writeText(m)
                          .catch((error) => guide(String(error)))
                      }
                    >
                      复制
                    </button>
                    <button
                      disabled={task.archived || locked}
                      onClick={() => {
                        patch({ draft: m });
                        setPopup(false);
                        composer.current?.focus();
                      }}
                    >
                      编辑
                    </button>
                  </div>
                </div>
                {(task.replies?.[i] !== undefined || task.paused?.[i] || task.interrupted?.[i] || task.failures?.[i]) && (
                  <div className="assistant">
                    <div>
                      {!!task.synced?.[i] && (
                        <small>已同步 {task.synced[i]} 项手动修改</small>
                      )}
                      {task.activity?.[i] && (
                        <ActivityDetails activity={task.activity[i]} />
                      )}
                      {task.paused?.[i] && (
                        <small className="paused-tag">已暂停</small>
                      )}
                      {task.interrupted?.[i] && <small className="paused-tag">对话已中断</small>}
                      {task.failures?.[i] && (
                        <fieldset className="chat-failure">
                          <legend>{task.failures[i].code === "history_save_pending" ? "聊天记录待保存" : "本轮未完成"}</legend>
                          <p>{task.failures[i].message}</p>
                          <small>{task.failures[i].code}</small>
                          <div className="reply-actions">
                            <button disabled={locked || task.archived || !!pending} onClick={() => {
                              if (task.failures?.[i]?.code === "history_save_pending") void retrySave(i);
                              else if (task.failures?.[i]?.resume) continueTurn(i);
                              else send(m, true, originalSelection(i), task.readOnlyTurns?.[i]);
                            }}>
                              {task.failures[i].code === "history_save_pending" ? "补存记录" : task.failures[i].resume ? "继续对话" : "重试"}
                            </button>
                            <button onClick={() => modelSettings.current?.open()}>模型设置</button>
                          </div>
                        </fieldset>
                      )}
                      {!!task.replies?.[i] && (
                        <Markdown text={task.replies[i]} />
                      )}
                      {!task.failures?.[i] && (task.paused?.[i] || task.interrupted?.[i] || i === latestReply) && (
                        <button
                          className="continue-chat"
                          disabled={locked || task.archived || !!pending}
                          onClick={() => continueTurn(i)}
                        >
                          继续对话
                        </button>
                      )}
                      <div className="reply-actions">
                        <button title={copyFeedback === task.id + ":" + i ? "已复制" : "复制回复"} aria-label="复制回复"
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(
                                task.replies?.[i] ?? "",
                              );
                              clearTimeout(copyTimer.current);
                              setCopyFeedback(task.id + ":" + i);
                              copyTimer.current = setTimeout(
                                () => setCopyFeedback(""),
                                1500,
                              );
                            } catch (e) {
                              guide(String(e));
                            }
                          }}
                        >
                          <Icon name={copyFeedback === task.id + ":" + i ? "check" : "copy"} size={15}/>
                        </button>
                        {!task.failures?.[i] && !task.interrupted?.[i] && !task.paused?.[i] && (
                          <>
                            {!m.startsWith("/") && <button title="重新生成说明" aria-label="重新生成说明" disabled={locked || task.archived} onClick={() => send(
                              "根据已完成的操作记录重新说明，不要修改工程。原请求：" + m.slice(0, 4000) + "\n当时的回复：" + (task.replies?.[i] ?? "").slice(0, 4000), false, originalSelection(i), true,
                            )}><Icon name="reset" size={15}/></button>}
                            <details className="thread-menu replay-menu"><summary aria-label="更多回复操作" title="更多回复操作"><Icon name="more" size={16}/></summary><div><button disabled={locked || task.archived} onClick={e => {e.currentTarget.closest("details")!.open=false;send(m, false, originalSelection(i), task.readOnlyTurns?.[i])}}>再次执行原请求</button></div></details>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ))
          )}
          {task.resets?.includes(task.messages.length) && (
            <div className="context-divider" role="separator">
              新开上下文
            </div>
          )}
          {!!pending && (
            <div className="assistant" aria-live="polite">
              <div>
                {activity && (
                  <ActivityDetails
                    live
                    activity={{ ...activity, stage: sync?.activeActivity?.stage, corrections: sync?.activeActivity?.corrections, durationMs: elapsed }}
                  />
                )}
                <Markdown text={delta || "正在处理…"} />
              </div>
            </div>
          )}
        </article>
        {awayFromBottom && (
          <button
            className="scroll-bottom"
            aria-label="滚动到底部"
            onClick={scrollToBottom}
          >
            ↓
          </button>
        )}
        {!task.archived && !task.messages.length && (
          <div className="composer-project">
            <label className="project-context">
              <Icon name="folder" size={14}/>
              <select aria-label="新对话所在项目" value={task.projectId} onChange={e => void newChat(e.target.value)}>
                {projects.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
              </select>
              <Icon name="down" size={12}/>
            </label>
          </div>
        )}
        {!task.archived && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            {!!task.queue?.length && (
              <ul className="message-queue" aria-label="待发送消息">
                {task.queue.map((item) => (
                  <li key={item.key}>
                    <span title={item.text}>{item.text}</span>
                    <button
                      type="button"
                      disabled={item.steering}
                      onClick={() => {
                        if (!item.confirmSend && !item.readOnly && !item.text.startsWith("/") && (turns.current.has(task.id) || detachedTurn)) pause(task.id, item);
                        else {

                          updateQueue(task.id, items => [{ ...item, confirmSend: false }, ...items.filter(q => q.key !== item.key)]);
                        }
                      }}
                    >
                      {item.steering ? "正在送达" : item.confirmSend ? "确认发送" : item.readOnly || item.text.startsWith("/") ? "优先排队" : pending || detachedTurn ? "纠正本轮" : "发送"}
                    </button>
                    <button
                      type="button"
                      aria-label={"移除待发送消息 " + item.text}
                      onClick={() => removeQueued(task.id, item.key)}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {task.queue?.some(item => item.confirmSend && !item.steering) && <button type="button"
              onClick={() => updateQueue(task.id, items => items.map(item => item.steering ? item : { ...item, confirmSend: false }))}>
              恢复待发送队列
            </button>}
            {menu && (
              <div className="slash-menu" role="listbox">
                {commands.map(([c, hint]) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={activeCommand === c}
                    ref={activeCommand === c ? activeOption : undefined}
                    key={c}
                    onClick={() => chooseCommand(c)}
                  >
                    {c} <small>{hint}</small>
                  </button>
                ))}
              </div>
            )}
            {detachedTurn && sync?.activeActivity && <ActivityDetails live activity={{
              ...sync.activeActivity, thinking: "", durationMs: elapsed,
            }} />}
            {targetRequest?.id === task.id && targetRequest.text === task.draft.trim() &&
              <fieldset><legend>要调整哪条音轨？</legend>{ambiguousTracks(targetRequest.text, summary?.tracks ?? []).map(t =>
                <button key={t.track_id} type="button" onClick={() => send(targetRequest.text.replace(gainTarget(targetRequest.text)![1], () => t.name),
                  false, { track_id: t.track_id, revision: summary!.revision, verify: true })}>{t.name} · {t.track_id}</button>)}</fieldset>}
            {sync?.historyNotice && <p role="status">{sync.historyNotice}</p>}
            {guidance && (
              <p role="status">
                {guidance}{" "}
                <button
                  type="button"
                  onClick={()=>modelSettings.current?.open()}
                >
                  打开模型设置
                </button>
              </p>
            )}
            <textarea
              ref={composer}
              aria-label="创作想法"
              placeholder="描述你想创作的音乐，输入 / 查看命令…"
              value={task.draft}
              onChange={(e) => {
                patch({ draft: e.target.value });
                historyIndex.current = -1;
                setPopup(true);
                setIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (menu) {
                  if (e.key === "Escape") {
                    setPopup(false);
                    e.preventDefault();
                    return;
                  }
                  if (["ArrowDown", "ArrowUp"].includes(e.key)) {
                    e.preventDefault();
                    setIndex(
                      (commandIndex +
                        (e.key === "ArrowDown" ? 1 : -1) +
                        commands.length) %
                        commands.length,
                    );
                    return;
                  }
                  if (
                    activeCommand &&
                    (e.key === "Tab" ||
                      (e.key === "Enter" && task.draft !== activeCommand))
                  ) {
                    e.preventDefault();
                    chooseCommand(activeCommand);
                    return;
                  }
                }
                if (
                  ["ArrowDown", "ArrowUp"].includes(e.key) &&
                  !task.draft.includes("\n") &&
                  task.messages.length
                ) {
                  const i = historyIndex.current;
                  if (i < 0 && e.key === "ArrowDown") return;
                  e.preventDefault();
                  if (i < 0) original.current = task.draft;
                  const next = Math.max(
                    -1,
                    Math.min(
                      task.messages.length - 1,
                      i + (e.key === "ArrowUp" ? 1 : -1),
                    ),
                  );
                  historyIndex.current = next;
                  patch({
                    draft:
                      next < 0
                        ? original.current
                        : task.messages[task.messages.length - 1 - next],
                  });
                  setPopup(false);
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <footer>
              <button type="button" popoverTarget="composer-tools" className="composer-plus" aria-label="添加到对话" title="添加到对话"><Icon name="plus"/></button>
              <div id="composer-tools" popover="auto" className="composer-tools"
                onClick={e=>{if((e.target as HTMLElement).closest("button"))e.currentTarget.hidePopover()}}>
              <button
                type="button"
                aria-label="选择参考音频"
                title="选择参考音频"
                onClick={async () => {
                  const id = task.id;
                  try {
                    const ref = await window.desktop.reference(id);
                    if (ref)
                      setTasks((all) =>
                        all.map((t) =>
                          t.id === id ? { ...t, draft: "/read " + ref } : t,
                        ),
                      );
                  } catch (e) {
                    setTasks((all) =>
                      all.map((t) =>
                        t.id === id
                          ? {
                              ...t,
                              messages: [...t.messages, "选择参考音频"],
                              replies: {
                                ...t.replies,
                                [t.messages.length]: String(e),
                              },
                            }
                          : t,
                      ),
                    );
                  }
                }}
              >
                <Icon name="sound"/>选择参考音频
              </button><button type="button" onClick={()=>modelSettings.current?.open("skills")}><Icon name="layers"/>管理创作技能</button>
              <button type="button" onClick={()=>modelSettings.current?.open("sounds")}><Icon name="sound"/>音源库</button></div>
              <label className="assistant-mode" data-mode={task.chatMode ?? "edit"}>
                <Icon name="shield" size={14}/>
                <span aria-hidden="true">{task.chatMode === "ask" ? "仅提供建议" : "可编辑工程"}</span>
                <Icon name="down" size={11}/>
                <select aria-label="助手编辑权限" value={task.chatMode ?? "edit"}
                  onChange={e => patch({chatMode: e.target.value as "edit" | "ask"})}>
                  <option value="edit">可编辑工程</option>
                  <option value="ask">仅提供建议</option>
                </select>
              </label>
              {modelControls}
              {(detachedTurn || (pending && turns.current.get(task.id)?.cancellable)) && (
                <button className="stop-turn" type="button" title="停止当前回复 (Esc)" aria-label="停止当前回复" onClick={() => pause(task.id)}>
                  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor"/></svg>
                </button>
              )}
              {(!(detachedTurn || (pending && turns.current.get(task.id)?.cancellable)) || !!task.draft.trim()) && <button className="submit-turn"
                disabled={!task.draft.trim()}
                aria-label="发送"
                title={pending || detachedTurn ? "加入待发送队列" : "发送"}
              >
                <Icon name="arrow" size={16}/>
              </button>}
            </footer>
          </form>
        )}
      </section>
      {arranging && (
        <>
          <div
            role="separator"
            aria-label="调整编曲台宽度"
            className="resize"
            onPointerDown={(e) =>
              e.currentTarget.setPointerCapture(e.pointerId)
            }
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId))
                resize(
                  Math.min(
                    innerWidth - (nav && innerWidth >= 950 ? 236 : 0) - 295,
                    Math.max(280, innerWidth - e.clientX),
                  ),
                );
            }}
          />
          <section className="studio" style={{ width: paneWidth }}>
            <header>
              <strong>编曲台</strong>
              <button
                aria-label="收起编曲台"
                onClick={() => setArranging(false)}
              >
                ×
              </button>
            </header>
            <Arranger
              key={task.id}
              id={task.id}
              generation={generation}
              invariants={sync?.invariants}
              chatSelection={editorSelection}
              selection={selected?.id === task.id ? selected : undefined}
              onAdd={add}
              onRebind={(t) => {
                setRebind(t);
                setTracks(true);
              }}
            />
          </section>
        </>
      )}
      {tracks && (
        <SoundBrowser
          key={task.id + ":" + (rebind?.track_id ?? "create")}
          id={task.id}
          track={rebind}
          close={() => setTracks(false)}
        />
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
