import { useEffect, useRef, useState } from "react";
import type { Desktop } from "./desktop-types";
import { checkedSkills, type Skill } from "./composer-options";
import {
  REPLY_STYLES,
  resolveReplyStyle,
  type ReplyStyleId,
} from "./reply-styles";

export type SettingsTab = "models" | "sounds" | "skills" | "general";
export const tabLabels = {
  models: "模型连接",
  sounds: "音源库",
  skills: "技能",
  general: "对话偏好",
};
export type PreferencesProps = {
  ptc:boolean;
  setPtc:(enabled:boolean)=>void;
  skills: Skill[];
  saveSkills: (skills: Skill[]) => void;
  style: ReplyStyleId;
  setStyle: (style: ReplyStyleId) => void;
  browse: () => void;
};

export function ResourceSettings({
  tab,
  id,
  skills,
  saveSkills,
  ptc, setPtc,
  style,
  setStyle,
  browse,
}: PreferencesProps & { tab: SettingsTab; id: string }) {
  const [sounds, setSounds] =
    useState<Awaited<ReturnType<Desktop["sounds"]>>>();
  const [query, search] = useState(""),
    [busy, lock] = useState(false),
    [error, report] = useState("");
  const [draft, edit] = useState<Skill>(),
    file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    if (tab === "sounds")
      window.desktop
        .sounds(id)
        .then((s) => {
          if (live) setSounds(s);
        })
        .catch((e) => {
          if (live) report(String(e));
        });
    return () => {
      live = false;
    };
  }, [tab, id]);
  async function soundAction(fn: () => Promise<unknown>) {
    lock(true);
    report("");
    try {
      await fn();
      setSounds(await window.desktop.sounds(id));
    } catch (e) {
      report(String(e));
    } finally {
      lock(false);
    }
  }
  function save(next: Skill[]) {
    try {
      checkedSkills(next.filter((s) => s.enabled));
      saveSkills(next);
      report("");
      return true;
    } catch (e) {
      report(String(e));
      return false;
    }
  }
  return (
    <section className="settings-pane">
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
          <h3>工具调用</h3>
          <label className="ptc-setting"><input type="checkbox" role="switch" checked={ptc} onChange={e=>setPtc(e.target.checked)}/> 程序化工具调用（PTC）</label>
          <p>允许助手用程序连续查询、筛选或编辑当前工程。沿用本轮编辑权限。设置对之后提交的消息生效，已提交或排队的消息保留原设置。</p>
        </>
      )}
      {tab === "sounds" && (
        <>
          <h3>此创作的音源</h3>
          <p>查看引擎可用的音源，或导入自己的 SoundFont。原文件会保留。</p>
          <div className="settings-actions">
            <button
              disabled={busy}
              onClick={() => soundAction(() => window.desktop.importSound(id))}
            >
              导入 SF2…
            </button>
            <button onClick={browse}>浏览与试听音色</button>
          </div>
          <input
            aria-label="筛选音源"
            placeholder="搜索名称或格式"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          {!sounds ? (
            <p>正在读取音源…</p>
          ) : (
            sounds
              .filter((r) =>
                (r.name + " " + r.format)
                  .toLowerCase()
                  .includes(query.toLowerCase()),
              )
              .map((r) => (
                <div key={r.id} className="resource-row">
                  <span>
                    <strong>{r.name}</strong>
                    <small>
                      {r.format.toUpperCase()} · {r.count} 个预设 ·{" "}
                      {r.availability === "available" ? "可用" : r.availability}
                    </small>
                  </span>
                  {r.removable && (
                    <button
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm("从此创作移除「" + r.name + "」？"))
                          void soundAction(() =>
                            window.desktop.removeSound(id, r.id),
                          );
                      }}
                    >
                      移除
                    </button>
                  )}
                </div>
              ))
          )}
        </>
      )}
      {tab === "skills" && (
        <>
          <h3>创作技能</h3>
          <p>
            启用的技能说明会随新消息发送给所选模型。导入前可以审阅，技能文件中的脚本不会执行。
          </p>
          {!draft ? (
            <>
              <div className="settings-actions">
                <button
                  onClick={() =>
                    edit({
                      id: crypto.randomUUID(),
                      name: "",
                      body: "",
                      enabled: false,
                    })
                  }
                >
                  新建技能
                </button>
                <button onClick={() => file.current?.click()}>
                  导入 SKILL.md…
                </button>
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
                    if (f.size > 64000) throw Error("说明过长");
                    const raw = (await f.text()).replace(/^\uFEFF/, "");
                    const header = raw.match(
                      /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/,
                    );
                    const name =
                      header?.[1]
                        .match(/^name:\s*(.+?)\s*$/m)?.[1]
                        ?.replace(/^['"]|['"]$/g, "") ||
                      f.name.replace(/\.md$/i, "");
                    const body = raw.slice(header?.[0].length ?? 0).trim();
                    checkedSkills([{ name, body }]);
                    edit({
                      id: crypto.randomUUID(),
                      name,
                      body,
                      enabled: false,
                    });
                    report("");
                  } catch (err) {
                    report(String(err));
                  }
                }}
              />
              {!skills.length && (
                <p>还没有技能。可添加常用的配器、和声或混音说明。</p>
              )}
              {skills.map((s) => (
                <div className="resource-row" key={s.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={s.enabled}
                      onChange={(e) =>
                        save(
                          skills.map((v) =>
                            v.id === s.id
                              ? { ...v, enabled: e.target.checked }
                              : v,
                          ),
                        )
                      }
                    />
                    {s.name}
                  </label>
                  <span>
                    <button onClick={() => edit({ ...s })}>编辑</button>
                    <button
                      onClick={() => {
                        if (window.confirm("删除技能「" + s.name + "」？"))
                          save(skills.filter((v) => v.id !== s.id));
                      }}
                    >
                      删除
                    </button>
                  </span>
                </div>
              ))}
            </>
          ) : (
            <div className="skill-editor">
              <label>
                技能名称
                <input
                  maxLength={80}
                  value={draft.name}
                  onChange={(e) => edit({ ...draft, name: e.target.value })}
                />
              </label>
              <label>
                技能说明
                <textarea
                  maxLength={8000}
                  rows={8}
                  value={draft.body}
                  onChange={(e) => edit({ ...draft, body: e.target.value })}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(e) =>
                    edit({ ...draft, enabled: e.target.checked })
                  }
                />
                启用技能
              </label>
              <div>
                <button
                  disabled={!draft.name.trim() || !draft.body.trim()}
                  onClick={() => {
                    const item = {
                      ...draft,
                      name: draft.name.trim(),
                      body: draft.body.trim(),
                    };
                    if (
                      save(
                        skills.some((s) => s.id === item.id)
                          ? skills.map((s) => (s.id === item.id ? item : s))
                          : [...skills, item],
                      )
                    )
                      edit(undefined);
                  }}
                >
                  保存技能
                </button>{" "}
                <button onClick={() => edit(undefined)}>取消</button>
              </div>
            </div>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
