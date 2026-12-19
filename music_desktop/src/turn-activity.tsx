import { memo, useEffect, useState } from "react";
import type { ChatToolEvent, TimelineLocation, TurnActivity, TurnSkillRef } from "./sync-types";

export type Activity = {
  stage?: string;
  corrections?: string[];
  skills?: TurnSkillRef[];
  durationMs: number;
  thinking: string;
  tools: ChatToolEvent[];
  progress?: string[];
  delivery?: TurnActivity["delivery"];
  projectResult?: TurnActivity["projectResult"];
};

export function restoreActivity(saved: TurnActivity, local?: Activity): Activity {
  return {
    ...local,
    durationMs: saved.durationMs ?? local?.durationMs ?? 0,
    thinking: local?.thinking ?? "",
    tools: saved.tools,
    corrections: saved.corrections,
    skills: saved.skills ?? local?.skills,
    delivery: saved.delivery,
    projectResult: saved.projectResult ?? local?.projectResult,
  };
}

const skillViaLabels: Record<TurnSkillRef["via"], string> = {
  pinned: "常驻",
  mention: "$指定",
  loaded: "按需读取",
};

function ElapsedTime({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  return <span aria-hidden="true" className="working-time">{minutes > 0 ? `${minutes}分${seconds % 60}秒` : `${seconds}秒`}</span>;
}

function receiptNeedsReview(tool: ChatToolEvent, live: boolean) {
  return tool.needsReview || tool.errorCode === "write_outcome_uncertain" || (!live && tool.phase === "start");
}

function receiptStatus(tool: ChatToolEvent, live: boolean) {
  if (receiptNeedsReview(tool, live)) return tool.phase === "start" ? "未收到回执" : "结果待核对";
  switch (tool.phase) {
    case "start": return "进行中";
    case "done": return tool.appliedRevision === undefined ? "完成" : `已更新至 r${tool.appliedRevision}`;
    case "error": return tool.errorCode === "plan_superseded" ? "已中止" : "失败";
  }
}

const toolErrorMessages: Readonly<Partial<Record<string, string>>> = {
  stale_expected_revision: "工程版本在执行前已变更。",
  read_only_explanation: "本轮设置为仅提供建议。",
  gain_target_mismatch: "工具选择的音轨与请求中的目标不同。",
  write_outcome_uncertain: "工程可能已有改动，需要核对当前状态。",
  write_interrupted: "上次写入尚未确认，需要先核对工程。",
  plan_superseded: "原计划已停止。",
};

export const ActivityDetails = memo(function ActivityDetails({ activity, startedAt, onLocate }: {
  activity: Activity;
  startedAt?: number;
  onLocate: (location: TimelineLocation) => void;
}) {
  const live = startedAt !== undefined;
  const { corrections, durationMs, progress, skills, thinking, tools, delivery } = activity;
  const writes = tools.filter(tool => tool.appliedRevision !== undefined).length;
  const review = tools.filter(tool => receiptNeedsReview(tool, live)).length;
  const failed = tools.filter(tool => tool.phase === "error" && !receiptNeedsReview(tool, live) && tool.errorCode !== "plan_superseded").length;
  const hasDetails = !!(tools.length || thinking || corrections?.length || progress?.length || delivery || skills?.length);
  const unresolvedFailed = failed > 0 && !delivery?.saved;
  const duration = `用时 ${(durationMs / 1000).toFixed(1)} 秒`;
  const located = live ? [] : tools.filter(tool => tool.phase === "done" && tool.location && !receiptNeedsReview(tool, false));
  const singleLocation = located.length === 1 ? located[0] : undefined;
  return (
    <div className={live ? "turn-activity working-card" : `turn-activity activity-summary${singleLocation ? " activity-with-location" : ""}`}>
      {live && (
        <div className="working-status">
          <i className="working-pulse" aria-hidden="true" />
          <span role="status">{activity.stage ?? "正在读取工程"}</span>
          <ElapsedTime startedAt={startedAt} />
        </div>
      )}
      {hasDetails ? (
        <details className="activity-details">
          <summary>
            <span>{live ? "工作详情" : duration}</span>
            {!live && delivery && <span className="activity-meta">{delivery.saved ? "工程已保存" : "待确认保存"}</span>}
            {!!review && <span className="receipt-warning">有改动待核对</span>}
            {unresolvedFailed && <span className="receipt-error">有操作未完成</span>}
          </summary>
          {!!skills?.length && (
            <div className="activity-skills" aria-label="本轮参考技能">
              <span className="activity-skills-label">参考技能</span>
              {skills.map(ref => (
                <span
                  key={ref.id}
                  className="activity-skill-badge"
                  data-via={ref.via}
                  title={`$${ref.id} · ${skillViaLabels[ref.via]}`}
                >
                  <span>{ref.name}</span>
                  <small>{skillViaLabels[ref.via]}</small>
                </span>
              ))}
            </div>
          )}
          {!!tools.length && <small>{tools.length} 次工具调用 · {writes} 次工程更新</small>}
          {!live && delivery && <p>{delivery.formAudit === "complete" ? "曲式检查完成" :
            delivery.formAudit === "failed" ? "曲式检查未通过" : "曲式待检查"} · 听感待试听确认</p>}
          {!!tools.length && (
            <ol className="activity-tools" aria-label="工具回执">
              {tools.map(tool => (
                <li key={tool.callId}>
                  <div className="receipt-header">
                    <span>{tool.label}</span>
                    <small className={receiptNeedsReview(tool, live)
                      ? "receipt-warning" : tool.phase === "error" && tool.errorCode !== "plan_superseded" ? "receipt-error" : undefined}>
                      {receiptStatus(tool, live)}
                    </small>
                  </div>
                  {(tool.summary || tool.errorCode || tool.durationMs !== undefined) && (
                    <div className="receipt-detail">
                      {tool.summary && <span>{tool.summary}</span>}
                      {tool.errorCode && (
                        <>
                          {Object.hasOwn(toolErrorMessages, tool.errorCode) && <span>{toolErrorMessages[tool.errorCode]}</span>}
                          <code>{tool.errorCode}</code>
                        </>
                      )}
                      {tool.durationMs !== undefined && <span>{tool.durationMs} ms</span>}
                      {tool.location && <button onClick={() => onLocate(tool.location!)}>定位到编曲台</button>}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
          {!!(corrections?.length || progress?.length) && (
            <ul className="activity-notes">
              {corrections?.map((text, i) => <li key={"correction-" + i}>本轮纠正 · {text}</li>)}
              {progress?.map((text, i) => <li key={"progress-" + i}>{text}</li>)}
            </ul>
          )}
          {thinking && (
            <details className="thinking-preview">
              <summary>思考过程</summary>
              <div>{thinking}</div>
            </details>
          )}
        </details>
      ) : !live && <span className="activity-duration">{duration}</span>}
      {singleLocation?.location && <button type="button" className="activity-locate"
        onClick={() => onLocate(singleLocation.location!)}>{singleLocation.appliedRevision === undefined ? "定位结果" : "定位改动"}</button>}
    </div>
  );
});
