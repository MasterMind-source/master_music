import { useEffect, useRef, useState } from "react";
import { ExportDiagnostics } from "./run-panel";
import { SoundLibrarySettings } from "./sound-library-settings";
import type { AmtStatus, SkillDetail, SkillMode, SkillSummary, Theme } from "./desktop-types";
import {
  filterSkills,
  skillCategoryFilters,
  skillCategoryLabels,
  skillScopeFilters,
  type SkillCategoryFilter,
  type SkillScopeFilter,
} from "./skill-filter";
import { Icon } from "./ui-icon";
import { useTheme } from "./theme";
import {
  REPLY_STYLES,
  resolveReplyStyle,
  type ReplyStyleId,
} from "./reply-styles";

export type SettingsTab = "models" | "sounds" | "skills" | "general" | "appearance";
export const tabLabels = {
  models: "模型连接",
  sounds: "音源库",
  skills: "技能",
  general: "对话偏好",
  appearance: "外观与快捷键",
};

const themes: Record<Theme, string> = { light: "极简", dark: "深炭", eyecare: "暖纸", neon: "霓虹" };

function ThemePicker() {
  const theme = useTheme();
  const label = themes[theme] ?? themes.light;
  const popover = useRef<HTMLDivElement>(null);
  return <div className="theme-menu">
    <button type="button" className="theme-trigger" popoverTarget="theme-popover"
      aria-label={`外观主题：${label}`} title="切换外观主题">
      <span>{label}</span>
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

export type PreferencesProps = {
  autoListen: boolean;
  listenVerified: boolean;
  listenUnavailable: boolean;
  setAutoListen: (enabled:boolean)=>void;
  ptc: boolean;
  setPtc: (enabled: boolean) => void;
  notifySound: boolean;
  setNotifySound: (enabled: boolean) => void;
  notifyDesktop: boolean;
  setNotifyDesktop: (enabled: boolean) => void;
  skills: SkillSummary[];
  onSkillsChange: (skills: SkillSummary[]) => void;
  style: ReplyStyleId;
  setStyle: (style: ReplyStyleId) => void;
};

type SkillCategory = SkillSummary["category"];
type SkillDraft = {
  editingExistingId?: string;
  scope: "user" | "project";
  id: string;
  idTouched: boolean;
  name: string;
  description: string;
  category: SkillCategory;
  allow_implicit_invocation: boolean;
  mode: SkillMode;
  body: string;
};

const providerLabels: Record<string, string> = {
  demucs_basic_pitch: "HTDemucs + Basic Pitch",
  basic_pitch_onnx: "Basic Pitch ONNX",
  bytedance_piano: "ByteDance Piano",
  deterministic_draft: "离线确定性草稿",
};

const SKILL_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_BYTES = 64 * 1024;
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

const modeOptions: { value: SkillMode; label: string; hint: string }[] = [
  { value: "auto", label: "自动按需", hint: "仅提供一句话索引，助手需要时自动加载" },
  { value: "pinned", label: "常驻", hint: "每轮对话直接注入完整正文" },
  { value: "off", label: "关闭", hint: "不参与自动发现，$ 指定与项目固定也不生效" },
];

const categoryLabels = skillCategoryLabels;

function slugifySkillId(source: string, existingIds: Set<string>): string {
  const ascii = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const base = ascii && /^[a-z0-9]/.test(ascii)
    ? ascii
    : "custom-" + Date.now().toString(36).slice(-6);
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base.slice(0, 58)}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `custom-${Date.now().toString(36)}`;
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      if (trimmed.startsWith('"')) return JSON.parse(trimmed);
    } catch {
      // fall through to simple unquote
    }
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseImportedMarkdown(raw: string, filename: string, existingIds: Set<string>): SkillDraft {
  const cleaned = raw.replace(/^\uFEFF/, "");
  const header = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(cleaned);
  const metaText = header?.[1] ?? "";
  const field = (key: string) => {
    const match = metaText.match(new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m"));
    return match ? unquoteYaml(match[1]) : undefined;
  };
  const body = (header ? cleaned.slice(header[0].length) : cleaned).trim();
  const baseFilename = filename.replace(/\.skill\.md$/i, "").replace(/\.md$/i, "");
  const name = field("name") || baseFilename || "未命名技能";
  const rawId = field("id");
  const id = rawId && SKILL_ID_RE.test(rawId)
    ? rawId
    : slugifySkillId(baseFilename || name, existingIds);
  const description =
    field("description") ||
    Array.from(body.replace(/\s+/g, " ").trim()).slice(0, 120).join("") ||
    name;
  const rawCategory = field("category");
  const category: SkillCategory =
    rawCategory === "genre" || rawCategory === "craft" || rawCategory === "custom"
      ? rawCategory
      : "custom";
  const implicitRaw = field("allow_implicit_invocation");
  const allow_implicit_invocation = implicitRaw === "false" ? false : true;
  return {
    scope: "user",
    id,
    idTouched: !!rawId,
    name: Array.from(name).slice(0, 80).join(""),
    description: Array.from(description).slice(0, 240).join(""),
    category,
    allow_implicit_invocation,
    mode: "auto",
    body,
  };
}

function formatSkillMarkdown(skill: SkillDetail): string {
  const lines = [
    "---",
    `id: ${JSON.stringify(skill.id)}`,
    `name: ${JSON.stringify(skill.name)}`,
    `description: ${JSON.stringify(skill.description)}`,
    `category: ${JSON.stringify(skill.category)}`,
    `allow_implicit_invocation: ${skill.allow_implicit_invocation ? "true" : "false"}`,
    "---",
    "",
    skill.body.trim(),
    "",
  ];
  return lines.join("\n");
}

function downloadSkillFile(skill: SkillDetail) {
  const blob = new Blob([formatSkillMarkdown(skill)], {
    type: "text/markdown;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${skill.id}.SKILL.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ResourceSettings({
  autoListen, listenVerified, listenUnavailable, setAutoListen,
  tab,
  id,
  skills,
  onSkillsChange,
  ptc,
  setPtc,
  notifySound,
  setNotifySound,
  notifyDesktop,
  setNotifyDesktop,
  style,
  setStyle,
  telemetryEnabled,
  telemetrySaving,
  telemetryError,
  updateTelemetry,
}: PreferencesProps & {
  tab: SettingsTab;
  id: string;
  telemetryEnabled: boolean | undefined;
  telemetrySaving: boolean;
  telemetryError: string;
  updateTelemetry: (enabled: boolean) => Promise<void>;
}) {
  const [error, report] = useState("");
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<SkillCategoryFilter>("all");
  const [scopeFilter, setScopeFilter] = useState<SkillScopeFilter>("all");
  const [busy, setBusy] = useState(false);
  const [draft, edit] = useState<SkillDraft>();
  const [preview, setPreview] = useState<SkillDetail>();
  const [amtStatus, setAmtStatus] = useState<AmtStatus>();
  const [amtBusy, setAmtBusy] = useState(false);
  const [amtMessage, setAmtMessage] = useState("");
  const [amtError, setAmtError] = useState("");
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (tab !== "general") return;
    let live = true;
    setAmtError("");
    void window.desktop.getAmtStatus(id).then((status) => {
      if (live) setAmtStatus(status);
    }).catch((cause) => {
      if (live) setAmtError(String(cause).replace(/^Error: /, ""));
    });
    return () => { live = false; };
  }, [tab, id]);

  async function refreshAmt() {
    setAmtBusy(true);
    setAmtError("");
    setAmtMessage("");
    try {
      setAmtStatus(await window.desktop.getAmtStatus(id));
    } catch (cause) {
      setAmtError(String(cause).replace(/^Error: /, ""));
    } finally {
      setAmtBusy(false);
    }
  }

  async function runAmtSetup() {
    setAmtBusy(true);
    setAmtError("");
    setAmtMessage("正在准备本地扒谱…");
    try {
      const next = await window.desktop.setupAmtRuntime(id);
      if (next) {
        setAmtStatus(next);
        setAmtMessage("本地扒谱已就绪。");
      } else {
        setAmtMessage("已取消准备本地扒谱。");
      }
    } catch (cause) {
      setAmtMessage("");
      setAmtError(String(cause).replace(/^Error: /, ""));
    } finally {
      setAmtBusy(false);
    }
  }

  if (tab === "sounds") return <SoundLibrarySettings id={id} />;

  const existingIds = new Set(skills.map((s) => s.id));
  const visible = filterSkills(skills, query, categoryFilter, scopeFilter);
  const hasSkillFilter = !!query.trim() || categoryFilter !== "all" || scopeFilter !== "all";
  const projectSkills = visible.filter((s) => s.source === "project");
  const officialSkills = visible.filter((s) => s.source === "builtin");
  const userSkills = visible.filter((s) => s.source === "user");
  const showProjectGroup = (scopeFilter === "all" || scopeFilter === "enabled" || scopeFilter === "project") && (projectSkills.length > 0 || scopeFilter === "project");
  const showOfficialGroup = scopeFilter === "all" || scopeFilter === "enabled" || scopeFilter === "builtin";
  const showUserGroup = scopeFilter === "all" || scopeFilter === "enabled" || scopeFilter === "user";

  async function refresh() {
    const next = await window.desktop.skills.list(id);
    onSkillsChange(next);
    return next;
  }

  async function changeMode(skill: Pick<SkillSummary, "id" | "source" | "bodySha256">, mode: SkillMode) {
    setBusy(true);
    report("");
    try {
      const next = await window.desktop.skills.setMode(id, skill.id, mode, {
        source: skill.source,
        bodySha256: skill.bodySha256,
      });
      onSkillsChange(next);
      if (preview?.id === skill.id) {
        const updated = next.find((item) => item.id === skill.id);
        setPreview({ ...preview, mode: updated?.mode ?? mode, projectPinned: updated?.projectPinned ?? preview.projectPinned });
      }
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function openPreview(skillId: string) {
    setBusy(true);
    report("");
    try {
      const detail = await window.desktop.skills.get(id, skillId);
      setPreview(detail);
      edit(undefined);
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function startEdit(skillId: string) {
    setBusy(true);
    report("");
    try {
      const detail = await window.desktop.skills.get(id, skillId);
      setPreview(undefined);
      edit({
        editingExistingId: detail.id,
        scope: detail.source === "project" ? "project" : "user",
        id: detail.id,
        idTouched: true,
        name: detail.name,
        description: detail.description,
        category: detail.category,
        allow_implicit_invocation: detail.allow_implicit_invocation,
        mode: detail.mode,
        body: detail.body,
      });
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function duplicateAsCustom(sourceId: string) {
    setBusy(true);
    report("");
    try {
      const detail = await window.desktop.skills.get(id, sourceId);
      const nextId = slugifySkillId(`${detail.id}-custom`, existingIds);
      setPreview(undefined);
      edit({
        scope: "user",
        id: nextId,
        idTouched: true,
        name: Array.from(`${detail.name}（自定义）`).slice(0, 80).join(""),
        description: detail.description,
        category: detail.category,
        allow_implicit_invocation: detail.allow_implicit_invocation,
        mode: "auto",
        body: detail.body,
      });
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function exportSkill(skillId: string) {
    report("");
    try {
      const detail =
        preview?.id === skillId
          ? preview
          : await window.desktop.skills.get(id, skillId);
      downloadSkillFile(detail);
    } catch (e) {
      report(String(e));
    }
  }

  async function deleteSkill(skill: SkillSummary) {
    const prompt = skill.source === "project"
      ? `删除当前项目技能「${skill.name}」？（若存在同名全局或官方技能将自动恢复）`
      : skill.overriddenBuiltin
        ? `删除自定义版本「${skill.name}」并恢复官方默认？`
        : `删除自定义技能「${skill.name}」？`;
    if (!window.confirm(prompt)) return;
    setBusy(true);
    report("");
    try {
      if (skill.source === "project") {
        await window.desktop.deleteProjectSkill(id, skill.id);
      } else {
        await window.desktop.skills.deleteUser(id, skill.id);
      }
      await refresh();
      if (preview?.id === skill.id) setPreview(undefined);
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function submitDraft() {
    if (!draft) return;
    const cleanName = draft.name.replace(/[\r\n]+/g, " ").trim();
    const cleanBody = draft.body.trim();
    if (!cleanName) {
      report("请填写技能名称");
      return;
    }
    if (!cleanBody) {
      report("请填写技能正文说明");
      return;
    }
    const resolvedId = (draft.id.trim() || slugifySkillId(cleanName, existingIds)).toLowerCase();
    if (!SKILL_ID_RE.test(resolvedId)) {
      report("技能 ID 仅支持小写字母、数字和连字符（且需以字母或数字开头）");
      return;
    }
    const cleanDesc = (
      draft.description.replace(/[\r\n]+/g, " ").trim() ||
      Array.from(cleanBody.replace(/\s+/g, " ")).slice(0, 120).join("") ||
      cleanName
    );
    if (utf8Bytes(cleanBody) > MAX_SKILL_BYTES - 1024) {
      report("技能正文超过 64 KiB 上限");
      return;
    }
    setBusy(true);
    report("");
    try {
      const payload = {
        id: resolvedId,
        name: cleanName,
        description: cleanDesc,
        category: draft.category,
        allow_implicit_invocation: draft.allow_implicit_invocation,
        body: cleanBody,
      };
      const saved = draft.scope === "project"
        ? await window.desktop.saveProjectSkill(id, payload)
        : await window.desktop.skills.saveUser(id, payload);
      if (saved.mode !== draft.mode) {
        const next = await window.desktop.skills.setMode(id, saved.id, draft.mode, {
          source: saved.source,
          bodySha256: saved.bodySha256,
        });
        onSkillsChange(next);
      } else {
        await refresh();
      }
      edit(undefined);
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
  }

  function renderSkillCard(skill: SkillSummary) {
    return (
      <article className="skill-card" key={skill.id} data-mode={skill.mode}>
        <div className="skill-card-main">
          <div className="skill-card-head">
            <strong>{skill.name}</strong>
            <code className="skill-id-tag">${skill.id}</code>
            {skill.source === "project" && (
              <span className="skill-chip skill-chip-strong">当前项目</span>
            )}
            <span className="skill-chip">{categoryLabels[skill.category]}</span>
            {skill.source === "project" && skill.mode === "off" && (
              <span className="skill-chip skill-chip-muted">待审阅（默认关闭）</span>
            )}
            {skill.overriddenBuiltin && (
              <span className="skill-chip skill-chip-strong">已覆盖官方</span>
            )}
            {skill.projectPinned && skill.mode !== "off" && (
              <span className="skill-chip skill-chip-strong">当前项目固定</span>
            )}
            {!skill.allow_implicit_invocation && (
              <span className="skill-chip skill-chip-muted">仅显式调用</span>
            )}
          </div>
          <p className="skill-card-desc">{skill.description}</p>
        </div>
        <div className="skill-card-controls">
          <div
            className="skill-mode-switch"
            role="group"
            aria-label={`${skill.name} 启用模式`}
          >
            {modeOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={skill.mode === opt.value}
                title={opt.hint}
                disabled={busy}
                onClick={() => {
                  if (skill.mode !== opt.value) void changeMode(skill, opt.value);
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="skill-card-actions">
            <button type="button" disabled={busy} onClick={() => void openPreview(skill.id)}>
              预览
            </button>
            {skill.source === "builtin" ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void duplicateAsCustom(skill.id)}
              >
                复制为自定义
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={() => void startEdit(skill.id)}>
                编辑
              </button>
            )}
            <button type="button" disabled={busy} onClick={() => void exportSkill(skill.id)}>
              导出
            </button>
            {(skill.source === "user" || skill.source === "project") && (
              <button
                type="button"
                className="settings-danger"
                disabled={busy}
                onClick={() => void deleteSkill(skill)}
              >
                {skill.overriddenBuiltin ? "恢复默认" : "删除"}
              </button>
            )}
          </div>
        </div>
      </article>
    );
  }

  return (
    <section className="settings-pane">
      {tab === "appearance" && (
        <section aria-label="外观与快捷键">
          <div className="appearance-theme">
            <h3>外观主题</h3>
            <ThemePicker/>
          </div>
          <section className="shortcut-settings" aria-labelledby="shortcuts-title">
            <h3 id="shortcuts-title">键盘快捷键</h3>
            <h4>对话</h4>
            <dl>
              <dt>
                <kbd>Enter</kbd> / <kbd>Shift+Enter</kbd>
              </dt>
              <dd>发送 / 换行</dd>
              <dt><kbd>Alt+↑</kbd></dt>
              <dd>从输入框编辑最后一条待发送消息</dd>
              <dt><kbd>↑ / ↓</kbd></dt>
              <dd>浏览历史输入，Esc 恢复草稿</dd>
              <dt>
                <kbd>Esc</kbd>
              </dt>
              <dd>关闭菜单、取消编辑或暂停生成</dd>
              <dt>
                <kbd>Ctrl/⌘+K</kbd>
              </dt>
              <dd>搜索对话</dd>
              <dt><kbd>Ctrl/⌘+N</kbd></dt><dd>新建工程</dd>
              <dt><kbd>Ctrl/⌘+B</kbd></dt><dd>展开或收起侧栏</dd>
              <dt><kbd>Ctrl/⌘+Shift+E</kbd></dt><dd>展开或收起编曲台</dd>
              <dt><kbd>Alt+← / →</kbd></dt><dd>返回上一个或前往下一个对话</dd>
              <dt><kbd>Ctrl/⌘+,</kbd></dt><dd>设置</dd>
              <dt>
                <kbd>Ctrl/⌘+/</kbd>
              </dt>
              <dd>快捷键</dd>
            </dl>
            <h4>编曲与钢琴卷帘</h4>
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
                <kbd>Ctrl/⌘+Z</kbd>
              </dt>
              <dd>撤回上一步</dd>
              <dt>
                <kbd>Ctrl/⌘+Shift+Z</kbd> / <kbd>Ctrl/⌘+Y</kbd>
              </dt>
              <dd>前进到下一步</dd>
              <dt>
                <kbd>Delete</kbd>
              </dt>
              <dd>删除选中项</dd>
            </dl>
          </section>
        </section>
      )}
      {tab === "general" && (
        <>
          <h3>回复风格</h3>
          <p>设置助手解释音乐和编曲的方式。</p>
          <select
            className="style-trigger"
            aria-label="回复风格"
            title={REPLY_STYLES[style].description}
            value={style}
            onChange={(e) => setStyle(resolveReplyStyle(e.target.value))}
          >
            {Object.values(REPLY_STYLES).map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
          <p>{REPLY_STYLES[style].description}</p>
          <details>
            <summary>更多设置</summary>
            <h3>故障排查</h3>
            <ExportDiagnostics id={id} />
            <label className="ptc-setting">
              <input type="checkbox" role="switch" checked={ptc}
                onChange={e => setPtc(e.target.checked)} /> 允许助手批量处理工程
            </label>
            <p>助手可连续查看、筛选或编辑工程，沿用本轮编辑权限。设置从下一条提交的消息开始生效。</p>
          </details>
          <h3>听审与优化</h3>
          <label className="ptc-setting">
            <input type="checkbox" role="switch" checked={autoListen} disabled={!autoListen && (!listenVerified || listenUnavailable)}
              onChange={e=>setAutoListen(e.target.checked)} /> 完整编曲后自动听审 1 轮
          </label>
          <p>{listenVerified
            ? "仅在本次使用应用期间对当前对话生效。更改模型连接后会自动关闭。"
            : "请先在模型连接中完成音频检测。检测通过前，工程音频会留在本机。"}</p>
          {listenVerified && <details>
            <summary>详情</summary>
            <p>自动听审需要工程支持一键撤销整轮优化，且参与播放的音轨均有可用音源。</p>
          </details>}
          <h3>任务完成提醒</h3>
          <div className="notification-settings">
            <label className="ptc-setting">
              <input
                type="checkbox"
                role="switch"
                checked={notifySound}
                onChange={(e) => setNotifySound(e.target.checked)}
              />{" "}
              任务完成提示音
            </label>
            <label className="ptc-setting">
              <input
                type="checkbox"
                role="switch"
                checked={notifyDesktop}
                onChange={(e) => setNotifyDesktop(e.target.checked)}
              />{" "}
              窗口失焦时系统通知
            </label>
          </div>
          <p>
            长程编曲或扒谱任务成功完成时触发轻提示音，并在窗口未聚焦时发送系统通知；暂停、失败或恢复历史时不会重复打扰。
          </p>
          <section aria-labelledby="telemetry-title" data-testid="telemetry-settings">
            <h3 id="telemetry-title">隐私与匿名诊断上报</h3>
            <label className="ptc-setting">
              <input type="checkbox" role="switch" data-testid="telemetry-toggle"
                aria-label="匿名诊断上报" aria-describedby="telemetry-summary telemetry-privacy"
                checked={telemetryEnabled === true} disabled={telemetryEnabled === undefined || telemetrySaving}
                onChange={event => void updateTelemetry(event.target.checked)} />
              匿名诊断上报
            </label>
            <p id="telemetry-summary">默认关闭。开启后上报应用版本、系统与架构、模型系列、事件类型与时间、工作流类型、错误代码、结束原因、耗时、字节数和令牌数。</p>
            <p id="telemetry-privacy">提示词、API 密钥、本地路径、音频、音符或 MIDI、工具参数原文、自定义服务地址和模型名称始终不会上传。</p>
            {telemetryError && <p className="settings-error" role="alert">{telemetryError}</p>}
          </section>
          <h3>本地音频扒谱</h3>
          <section className="amt-status-card" aria-label="本地音频扒谱状态">
            <div className="amt-status-head">
              <div>
                <strong>
                  {amtStatus?.device === "cuda" || amtStatus?.device === "cpu" ? "本地扒谱可用"
                    : amtStatus ? "可生成离线扒谱草稿" : "正在查看本地扒谱状态…"}
                </strong>
              </div>
              <div className="amt-status-actions">
                <button type="button" disabled={amtBusy} onClick={() => void refreshAmt()}>
                  刷新状态
                </button>
                {amtBusy ? (
                  <button type="button" onClick={() => void window.desktop.cancelAmtSetup(id)}>
                    取消准备
                  </button>
                ) : (
                  <button type="button" className="settings-primary" onClick={() => void runAmtSetup()}>
                    准备本地扒谱
                  </button>
                )}
              </div>
            </div>
            {amtMessage && <small role="status">{amtMessage}</small>}
            {amtError && <p className="settings-error" role="alert">暂时无法准备本地扒谱，请查看详情后重试。</p>}
            {(amtStatus || amtError) && <details>
              <summary>详情</summary>
              {amtError && <p>{amtError}</p>}
              {amtStatus && <small>Python：{amtStatus.python ? "已检测" : "未配置"} · 模型目录：
                {amtStatus.modelDir ? "已挂载" : "未挂载"} · 已校验 {Object.keys(amtStatus.loadedTrustedWeights).length} 个可信权重</small>}
              <div className="amt-provider-chips" aria-label="可用扒谱引擎">
                {amtStatus?.providers.map((item) => (
                  <span
                    key={item.id}
                    className={`skill-chip ${item.available ? "skill-chip-strong" : "skill-chip-muted"}`}
                    title={item.reason ?? ""}
                  >
                    {providerLabels[item.id] ?? item.id}
                    {item.available && item.device && item.device !== "unknown" ? ` · ${item.device.toUpperCase()}` : item.available ? " · 可用" : " · 未就绪"}
                  </span>
                ))}
              </div>
            </details>}
          </section>
        </>
      )}
      {tab === "skills" && (
        <div className="skills-settings">
          <div className="settings-page-title">
            <div>
              <h3>创作技能</h3>
              <p>
                默认仅向助手提供一句话目录，按需读取正文；也可设为「常驻」、在输入框键入{" "}
                <code>$skill-id</code> 临时指定，或在项目工具栏固定。技能仅提供文本指导，不执行任何脚本。
              </p>
            </div>
          </div>

          {!draft && !preview && (
            <>
              <div className="sound-library-toolbar">
                <label className="settings-search" aria-label="搜索创作技能">
                  <Icon name="search" size={15} />
                  <input
                    type="search"
                    placeholder="搜索技能名称、$id 或说明…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="settings-primary"
                  onClick={() => {
                    report("");
                    edit({
                      scope: "user",
                      id: "",
                      idTouched: false,
                      name: "",
                      description: "",
                      category: "custom",
                      allow_implicit_invocation: true,
                      mode: "auto",
                      body: "",
                    });
                  }}
                >
                  新建技能
                </button>
                <button
                  type="button"
                  onClick={() => file.current?.click()}
                >
                  导入 SKILL.md…
                </button>
              </div>

              <div className="skill-settings-filters" aria-label="技能筛选">
                <div className="skill-filter-row" role="group" aria-label="按分类筛选">
                  {skillCategoryFilters.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className="skill-filter-chip"
                      aria-pressed={categoryFilter === opt.value}
                      onClick={() => setCategoryFilter(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <div className="skill-filter-row" role="group" aria-label="按来源和状态筛选">
                  {skillScopeFilters.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className="skill-filter-chip"
                      aria-pressed={scopeFilter === opt.value}
                      onClick={() => setScopeFilter(opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                  {hasSkillFilter && (
                    <button
                      type="button"
                      className="skill-filter-reset"
                      onClick={() => {
                        setQuery("");
                        setCategoryFilter("all");
                        setScopeFilter("all");
                      }}
                    >
                      清空筛选
                    </button>
                  )}
                </div>
              </div>

              <input
                hidden
                type="file"
                accept=".md,text/markdown"
                ref={file}
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (!f) return;
                  try {
                    if (f.size > MAX_SKILL_BYTES) throw Error("技能文件超过 64 KiB 上限");
                    const raw = await f.text();
                    const parsed = parseImportedMarkdown(raw, f.name, existingIds);
                    if (!parsed.body) throw Error("技能正文为空");
                    report("");
                    edit(parsed);
                  } catch (err) {
                    report(String(err));
                  }
                }}
              />

              {error && (
                <p className="settings-error" role="alert">
                  {error}
                </p>
              )}

              {showProjectGroup && (
                <section className="skill-group" aria-label="当前项目技能">
                  <div className="skill-group-head">
                    <h4>当前项目技能</h4>
                    <small>{projectSkills.length} 项 · 仅当前工程生效</small>
                  </div>
                  {projectSkills.length ? (
                    <div className="skill-list">
                      {projectSkills.map(renderSkillCard)}
                    </div>
                  ) : (
                    <p className="skill-empty">
                      {hasSkillFilter ? "没有匹配的当前项目技能。" : "当前项目暂无专属技能。"}
                    </p>
                  )}
                </section>
              )}

              {showOfficialGroup && (
                <section className="skill-group" aria-label="官方精选库">
                  <div className="skill-group-head">
                    <h4>官方精选库</h4>
                    <small>{officialSkills.length} 项</small>
                  </div>
                  {officialSkills.length ? (
                    <div className="skill-list">
                      {officialSkills.map(renderSkillCard)}
                    </div>
                  ) : (
                    <p className="skill-empty">
                      {hasSkillFilter ? "没有匹配的官方技能。" : "暂无官方内置技能。"}
                    </p>
                  )}
                </section>
              )}

              {showUserGroup && (
                <section className="skill-group" aria-label="我的技能">
                  <div className="skill-group-head">
                    <h4>我的技能</h4>
                    <small>{userSkills.length} 项</small>
                  </div>
                  {userSkills.length ? (
                    <div className="skill-list">
                      {userSkills.map(renderSkillCard)}
                    </div>
                  ) : (
                    <p className="skill-empty">
                      {hasSkillFilter
                        ? "没有匹配的自定义技能。"
                        : "还没有自定义技能。可点击「新建技能」、「导入 SKILL.md」或从官方精选库「复制为自定义」。"}
                    </p>
                  )}
                </section>
              )}
            </>
          )}

          {preview && !draft && (
            <div className="skill-preview">
              <div className="skill-preview-bar">
                <button
                  type="button"
                  onClick={() => {
                    setPreview(undefined);
                    report("");
                  }}
                >
                  <Icon name="back" size={14} /> 返回列表
                </button>
                <div className="skill-card-actions">
                  {preview.source === "builtin" ? (
                    <button
                      type="button"
                      className="settings-primary"
                      onClick={() => void duplicateAsCustom(preview.id)}
                    >
                      复制为自定义
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="settings-primary"
                      onClick={() => void startEdit(preview.id)}
                    >
                      编辑
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => downloadSkillFile(preview)}
                  >
                    导出 SKILL.md
                  </button>
                </div>
              </div>
              <div className="skill-preview-meta">
                <div className="skill-card-head">
                  <h4>{preview.name}</h4>
                  <code className="skill-id-tag">${preview.id}</code>
                  <span className="skill-chip">
                    {preview.source === "project" ? "当前项目" : preview.source === "builtin" ? "官方精选" : "我的技能"}
                  </span>
                  <span className="skill-chip">{categoryLabels[preview.category]}</span>
                </div>
                <p>{preview.description}</p>
                <div className="skill-mode-switch" role="group" aria-label="技能启用模式">
                  {modeOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={preview.mode === opt.value}
                      disabled={busy}
                      onClick={() => void changeMode(preview, opt.value)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              {error && (
                <p className="settings-error" role="alert">
                  {error}
                </p>
              )}
              <pre className="skill-preview-body">{preview.body.trim()}</pre>
            </div>
          )}

          {draft && (
            <div className="skill-editor">
              <div className="skill-editor-grid">
                <label>
                  技能名称
                  <input
                    maxLength={80}
                    placeholder="例如：个人混音审听清单"
                    value={draft.name}
                    onChange={(e) => {
                      const name = e.target.value;
                      edit({
                        ...draft,
                        name,
                        id: draft.idTouched
                          ? draft.id
                          : name.trim()
                            ? slugifySkillId(name, existingIds)
                            : "",
                      });
                    }}
                  />
                </label>
                <label>
                  技能 ID（用于 $skill-id 指定）
                  <input
                    maxLength={64}
                    placeholder="如 my-mix-checklist（留空自动生成）"
                    disabled={!!draft.editingExistingId}
                    value={draft.id}
                    onChange={(e) =>
                      edit({
                        ...draft,
                        id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""),
                        idTouched: true,
                      })
                    }
                  />
                </label>
              </div>
              <label>
                一句话触发说明
                <input
                  maxLength={240}
                  placeholder="说明适用场景或编曲/混音重点，助手在目录中据此决定何时加载"
                  value={draft.description}
                  onChange={(e) => edit({ ...draft, description: e.target.value })}
                />
              </label>
              <div className="skill-editor-grid">
                <label>
                  分类
                  <select
                    value={draft.category}
                    onChange={(e) =>
                      edit({ ...draft, category: e.target.value as SkillCategory })
                    }
                  >
                    <option value="custom">自定义</option>
                    <option value="genre">曲风</option>
                    <option value="craft">工艺</option>
                  </select>
                </label>
                <label>
                  启用模式
                  <select
                    value={draft.mode}
                    onChange={(e) =>
                      edit({ ...draft, mode: e.target.value as SkillMode })
                    }
                  >
                    {modeOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="skill-editor-check">
                <input
                  type="checkbox"
                  checked={draft.allow_implicit_invocation}
                  onChange={(e) =>
                    edit({
                      ...draft,
                      allow_implicit_invocation: e.target.checked,
                    })
                  }
                />
                允许助手在「自动按需」模式下主动读取此技能
              </label>
              <label>
                <span className="skill-editor-label-row">
                  <span>技能正文（Markdown）</span>
                  <small>
                    {(utf8Bytes(draft.body) / 1024).toFixed(1)} / 64 KiB
                  </small>
                </span>
                <textarea
                  rows={10}
                  placeholder="写下你的配器、演奏、混音或审听习惯…"
                  value={draft.body}
                  onChange={(e) => edit({ ...draft, body: e.target.value })}
                />
              </label>
              {error && (
                <p className="settings-error" role="alert">
                  {error}
                </p>
              )}
              <div className="settings-actions">
                <button
                  type="button"
                  className="settings-primary"
                  disabled={busy}
                  onClick={() => void submitDraft()}
                >
                  保存技能
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    edit(undefined);
                    report("");
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
