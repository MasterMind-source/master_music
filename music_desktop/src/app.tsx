import { ModelSettings } from "./model-settings";
import { Arranger, colors } from "./arranger";
import { SoundBrowser } from "./sound-browser";
import type { Track, Summary, SyncState, ChatToolEvent } from "./desktop-types";
import type { ChatFailure } from "./sync-types";
import { REPLY_STYLES, resolveReplyStyle } from "./reply-styles";
import { Markdown } from "./markdown";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "./workbench.css";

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
  archived?: boolean;
  pinned?: boolean;
  paused?: Record<number, true>;
  interrupted?: Record<number, true>;
  turnIds?: Record<number, string>;
  failures?: Record<number, ChatFailure>;
  resets?: number[];
  activity?: Record<number, Activity>;
};
type Activity = {
  durationMs: number;
  thinking: string;
  tools: ChatToolEvent[];
  progress?: string[];
};
type QueuedMessage = {
  key: string;
  text: string;
  style: ReturnType<typeof resolveReplyStyle>;
};
type Project = { id: string; title: string; collapsed?: boolean };
const defaultProject = { id: "default", title: "我的音乐" };
const replyStyleKey = "music-reply-style";
const workspaceKey = "music-workspace";
const emptyTask = (projectId = defaultProject.id): Task => ({
  id: crypto.randomUUID(),
  projectId,
  title: "新创作",
  messages: [],
  draft: "",
});

type Workspace = { projects: Project[]; tasks: Task[]; active: string };

function loadWorkspace(): Workspace {
  const fallback: Workspace = {
    projects: [defaultProject],
    tasks: [emptyTask()],
    active: "",
  };
  try {
    const saved = JSON.parse(localStorage.getItem(workspaceKey) ?? "null");
    if (saved?.projects?.length && saved.tasks?.length)
      return saved as Workspace;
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
    if (task.replies?.[index] !== undefined || task.paused?.[index] ||
        task.interrupted?.[index] || task.failures?.[index]) continue;
    const outcome = turnId === state.lastCommittedTurnId ? state.lastTurnOutcome : undefined;
    if (outcome) {
      next = { ...next, replies: { ...next.replies, [index]: outcome.text } };
      if (outcome.status === "aborted") next.paused = { ...next.paused, [index]: true };
      if (outcome.failure) next.failures = { ...next.failures, [index]: outcome.failure };
    } else if (turnId === state.lastCommittedTurnId) {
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
          思考与工作中 · {(activity.durationMs / 1000).toFixed(1)}s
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
  const modelSettings = useRef<{ open: () => void }>(null);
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
  const [nav, setNav] = useState(() => innerWidth >= 950);
  const [tracks, setTracks] = useState(false);
  const [arranging, setArranging] = useState(() => innerWidth >= 1080);
  const [rebind, setRebind] = useState<Track>(),
    [paneWidth, resize] = useState(Math.round(innerWidth * 0.47)),
    [guidance, guide] = useState(""),
    [sync, setSync] = useState<SyncState>();
  useEffect(() => {
    try {
      localStorage.setItem(workspaceKey, JSON.stringify(workspace));
    } catch {}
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
  const [queueByTask, setQueueByTask] = useState<
    Record<string, QueuedMessage[]>
  >({});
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
  const heldQueues = useRef(new Set<string>());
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
  const delta = deltaByTask[task.id];
  const activity = activityByTask[task.id];
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const query = searchOpen ? search.trim().toLocaleLowerCase() : "";
  const matches = query
    ? tasks.filter((t) =>
        [t.title, ...t.messages, ...Object.values(t.replies ?? {})].some(
          (value) => value.toLocaleLowerCase().includes(query),
        ),
      )
    : [];
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        !event.isComposing &&
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        setNav(true);
        setSearchOpen((open) => !open);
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
    if (!pending) return;
    const update = () => setElapsed(Date.now() - pending);
    update();
    const timer = setInterval(update, 100);
    return () => clearInterval(timer);
  }, [pending]);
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
    const recover = (state: SyncState) => {
      if (turns.current.has(task.id)) return;
      setTasks((all) => all.map((thread) => thread.id === task.id ? reconcileTurn(thread, state) : thread));
    };
    const off = window.desktop.onSyncState((id, s) => {
      if (id === task.id) {
        received = true;
        setSync(s);
        recover(s);
      }
    });
    window.desktop
      .syncState(task.id)
      .then((s) => {
        if (live && !received) {
          setSync(s);
          recover(s);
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
  function send(prompt = task.draft, priority = false) {
    const message = prompt.trim();
    if (!message || locked || task.archived) return;
    if (!message.startsWith("/") && !model) {
      guide("请先配置模型，再发送这条消息。");
      return;
    }
    guide("");
    setPopup(false);
    historyIndex.current = -1;
    scrollToBottom();
    const item = { key: crypto.randomUUID(), text: message, style: replyStyle };
    heldQueues.current.delete(task.id);
    if (turns.current.has(task.id) || queueByTask[task.id]?.length) {
      setQueueByTask((all) => ({
        ...all,
        [task.id]: priority
          ? [item, ...(all[task.id] ?? [])]
          : [...(all[task.id] ?? []), item],
      }));
      patch({ draft: "" });
    } else {
      void runTurn(task, item, true);
    }
  }
  useEffect(() => {
    for (const thread of tasks) {
      const next = queueByTask[thread.id]?.[0];
      if (
        !next ||
        turns.current.has(thread.id) ||
        heldQueues.current.has(thread.id)
      )
        continue;
      removeQueued(thread.id, next.key);
      void runTurn(thread, next, false);
    }
  }, [tasks, pendingByTask, queueByTask]);

  function pause(id: string, steer?: QueuedMessage) {
    const turn = turns.current.get(id);
    if (!turn?.cancellable) return;
    if (steer) {
      heldQueues.current.delete(id);
      setQueueByTask((all) => ({
        ...all,
        [id]: [
          steer,
          ...(all[id] ?? []).filter((item) => item.key !== steer.key),
        ],
      }));
    } else {
      heldQueues.current.add(id);
    }
    void window.desktop.cancelChat(id, turn.turnId).catch((error) => guide(String(error)));
  }
  function continueTurn(index: number) {
    const request = task.messages[index];
    const excerpt =
      index < contextStart ? task.replies?.[index]?.slice(-1200) : undefined;
    send(
      "请基于当前工程状态继续上一项工作。先核对已完成的改动，再处理剩余部分。" +
        (request ? "\n原请求：" + request.slice(0, 600) : "") +
        (excerpt ? "\n此前回复节选：" + excerpt : ""),
      true,
    );
  }
  function removeQueued(id: string, key: string) {
    setQueueByTask(({ [id]: queue, ...all }) => {
      const remaining = queue?.filter((item) => item.key !== key);
      return remaining?.length ? { ...all, [id]: remaining } : all;
    });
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
      title: index || t.title !== "新创作" ? t.title : message.slice(0, 22),
      messages: [...t.messages, message],
      sentAt: { ...t.sentAt, [index]: startedAt },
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
        save(await window.desktop.command(id, message));
      } else {
        const beforeState = window.desktop.syncState(id).catch(() => undefined);
        const reply = await window.desktop.chat(id, message, style, running.turnId);
        if (typeof reply !== "string") {
          save(running.text, 0, true);
          if (reply.historyError && activeId.current === id)
            guide(reply.historyError);
          return;
        }
        heldQueues.current.delete(id);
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
      heldQueues.current.delete(id);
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
      if ((event.ctrlKey || event.metaKey) && event.key === "/") {
        if (document.querySelector("dialog[open], .sound-browser")) return;
        event.preventDefault();
        shortcuts.current?.showModal();
      }
      if (
        event.key !== "Escape" ||
        document.querySelector("dialog[open], .sound-browser, [data-daw-menu]")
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
      if (!running?.cancellable) return;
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
  function createProject() {
    const project = { id: crypto.randomUUID(), title: "新项目" };
    const created = emptyTask(project.id);
    setWorkspace((w) => ({
      projects: [...w.projects, project],
      tasks: [...w.tasks, created],
      active: created.id,
    }));
    setRenaming(project.id);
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
              t.id === thread.id ? { ...t, archived: action === "archive" } : t,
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
      const created = emptyTask(thread.projectId);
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
              all.map((t) => (t.id === thread.id ? { ...t, title } : t)),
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
                📌{" "}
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
          <summary aria-label={thread.title + " 对话操作"}>⋯</summary>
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
                        t.id === thread.id ? { ...t, pinned: !t.pinned } : t,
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
                    !!queueByTask[thread.id]?.length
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
                !!queueByTask[thread.id]?.length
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
  return (
    <main>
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
        <button
          title="项目导航"
          aria-expanded={nav}
          onClick={() => setNav(!nav)}
        >
          ☰
        </button>
        <button
          title="编曲时间线"
          aria-expanded={arranging}
          onClick={() => setArranging(!arranging)}
        >
          ▤
        </button>
        <button
          title="声音浏览器"
          aria-expanded={tracks}
          onClick={() => {
            if (tracks) setTracks(false);
            else add();
          }}
        >
          ♫
        </button>
        <button
          title="模型与提供商"
          onClick={() =>
            document.querySelector<HTMLButtonElement>(".model-trigger")?.click()
          }
        >
          ⚙
        </button>
        <button
          title="键盘快捷键"
          aria-label="键盘快捷键"
          onClick={() => shortcuts.current?.showModal()}
        >
          ?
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
              onClick={() => setSearchOpen(!searchOpen)}
            >
              🔍
            </button>
          </strong>
          {searchOpen && (
            <input
              className="thread-search"
              aria-label="搜索标题或消息"
              placeholder="搜索标题或消息"
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !e.nativeEvent.isComposing)
                  setSearchOpen(false);
              }}
            />
          )}
          <button disabled={locked} onClick={createProject}>
            ＋ 新建项目
          </button>
          <button
            disabled={locked}
            onClick={async () => {
              try {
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
          <div className="project-list">
            {query ? (
              matches.length ? (
                matches.map(threadRow)
              ) : (
                <small>没有匹配的对话</small>
              )
            ) : (
              <>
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
                          {project.collapsed ? "▸" : "▾"} {project.title}
                        </button>
                      )}
                      <button
                        title="新建对话"
                        disabled={locked}
                        onClick={() => addThread(project.id)}
                      >
                        ＋
                      </button>
                      <button
                        title="重命名项目"
                        disabled={locked}
                        onClick={() => setRenaming(project.id)}
                      >
                        ✎
                      </button>
                    </div>
                    {!project.collapsed &&
                      tasks
                        .filter(
                          (t) => t.projectId === project.id && !t.archived,
                        )
                        .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))
                        .map(threadRow)}
                  </section>
                ))}
                <details>
                  <summary>
                    已归档对话 ({tasks.filter((t) => t.archived).length})
                  </summary>
                  {tasks.filter((t) => t.archived).map(threadRow)}
                </details>
              </>
            )}
          </div>
          <div className="track-heading">
            <small>当前音轨 · {summary?.tracks.length ?? "…"}</small>
            <button title="手动添加音轨" onClick={add}>
              ＋
            </button>
          </div>
          <div className="sidebar-tracks">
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
      <section className="work">
        <header>
          <span>
            {task.title}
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
          <button
            aria-expanded={arranging}
            onClick={() => setArranging(!arranging)}
          >
            编曲台
          </button>
          <details className="thread-menu chat-menu">
            <summary aria-label="聊天操作">⋯</summary>
            <div>
              <button
                disabled={locked || !!pending || !!queueByTask[task.id]?.length || task.archived}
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
                  !!queueByTask[task.id]?.length ||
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
              <h1>今天想创作什么？</h1>
              <p className="empty-sub">
                在左侧与 AI 对话，或直接在右侧编曲台手动调整——所有改动实时同步。
              </p>
              <div className="chips">
                {["写一段爵士和弦", "编排一段鼓点", "/tracks"].map((v) => (
                  <button key={v} onClick={() => patch({ draft: v })}>
                    {v}
                  </button>
                ))}
              </div>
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
                          <legend>模型请求失败</legend>
                          <p>{task.failures[i].message}</p>
                          <small>{task.failures[i].code}</small>
                          <div className="reply-actions">
                            <button disabled={locked || task.archived || !!pending} onClick={() => {
                              if (task.failures?.[i]?.resume) continueTurn(i);
                              else send(m, true);
                            }}>
                              {task.failures[i].resume ? "继续对话" : "重试"}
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
                        <button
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
                          {copyFeedback === task.id + ":" + i
                            ? "已复制"
                            : "复制"}
                        </button>
                        {!task.failures?.[i] && !task.interrupted?.[i] && !task.paused?.[i] && (
                          <button disabled={locked || task.archived} onClick={() => send(m)}>
                            重试
                          </button>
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
                    activity={{ ...activity, durationMs: elapsed }}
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
        {!task.archived && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            {!!queueByTask[task.id]?.length && (
              <ul className="message-queue" aria-label="待发送消息">
                {queueByTask[task.id].map((item) => (
                  <li key={item.key}>
                    <span title={item.text}>{item.text}</span>
                    <button
                      type="button"
                      onClick={() => {
                        if (turns.current.has(task.id)) pause(task.id, item);
                        else {
                          heldQueues.current.delete(task.id);
                          setQueueByTask((all) => ({
                            ...all,
                            [task.id]: [
                              item,
                              ...(all[task.id] ?? []).filter(
                                (m) => m.key !== item.key,
                              ),
                            ],
                          }));
                        }
                      }}
                    >
                      立即插话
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
            {guidance && (
              <p role="status">
                {guidance}{" "}
                <button
                  type="button"
                  onClick={() =>
                    document
                      .querySelector<HTMLButtonElement>(".model-trigger")
                      ?.click()
                  }
                >
                  打开模型设置
                </button>
              </p>
            )}
            <textarea
              ref={composer}
              aria-label="创作想法"
              placeholder="描述你的音乐，或输入 / 选择命令…"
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
                ＋
              </button>
              <ModelSettings
                key={task.id}
                settingsRef={modelSettings}
                id={task.id}
                onChanged={(ready) => {
                  setModel(ready);
                  if (ready) guide("");
                }}
              />
              <select
                className="style-trigger"
                aria-label="回复风格"
                title={REPLY_STYLES[replyStyle].description}
                value={replyStyle}
                onChange={(e) =>
                  setReplyStyle(resolveReplyStyle(e.target.value))
                }
              >
                {Object.values(REPLY_STYLES).map(
                  ({ id, label, description }) => (
                    <option key={id} value={id} title={description}>
                      {label}
                    </option>
                  ),
                )}
              </select>
              {pending && turns.current.get(task.id)?.cancellable && (
                <button type="button" onClick={() => pause(task.id)}>
                  暂停
                </button>
              )}
              <button
                disabled={!task.draft.trim()}
                aria-label="发送"
                title={pending ? "加入待发送队列" : "发送"}
              >
                ↑
              </button>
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
