import { randomUUID } from "node:crypto";
import type { Phase, RefineState } from "./listen-contract";

type Result = Pick<RefineState, "revision" | "group_id" | "diagnosis" | "message">;
export class ListenRefineLease {
  readonly run = randomUUID();
  private controller = new AbortController();
  private phase: Phase = "render";
  private settled = false;
  readonly work: Promise<void>;
  constructor(
    readonly revision: number,
    readonly auto: boolean,
    execute: (run: string, signal: AbortSignal, progress: (phase: Phase) => void) => Promise<Result>,
    private publish: (state: RefineState) => void,
    readonly targetEndpoint: string,
  ) {
    const { signal } = this.controller;
    this.work = Promise.resolve().then(async () => {
      if (signal.aborted) return;
      this.update(true);
      try {
        const result = await execute(this.run, signal, (phase) => {
          if (signal.aborted) return;
          this.phase = phase;
          this.update(true);
        });
        if (!signal.aborted) this.update(false, result);
      } catch (error) {
        if (signal.aborted) return;
        const message = failureMessage(String(error), this.phase);
        if (!/recovery_required|commit_unconfirmed/.test(String(error))) this.phase = "abort";
        this.update(false, { message });
      }
    });
  }
  private update(running: boolean, result: Result = {}) {
    if (this.settled) return;
    this.settled = !running;
    this.publish({ run: this.run, sourceRevision: this.revision, phase: this.phase, running, ...result });
  }
  cancel() {
    if (this.settled || this.controller.signal.aborted) return;
    this.controller.abort();
    const message = this.phase === "commit" ? "已停止等待，请重新打开工程确认优化是否已保存。" : "听审已取消。";
    this.phase = "cancel";
    this.update(false, { message });
  }
}

function failureMessage(reason: string, phase: Phase) {
  if (/stale|invalid_txn_id|session_generation|history_group/.test(reason)) return "工程已变化，本次优化未应用。";
  if (/invalid_grant|understanding_unverified|capability_disabled/.test(reason))
    return "音频连接受限，请检查模型连接和试听授权后重试。";
  if (/missing_dependency|缺失音源/.test(reason)) return "请先更换、重连或静音缺失音源的轨道。";
  if (/locked_scope/.test(reason)) return "优化涉及已锁定的部分，本次修改未应用。";
  if (/recovery_required|commit_unconfirmed/.test(reason)) return "请重新打开工程，确认优化是否已保存。";
  if (/分组撤销|candidate_unavailable/.test(reason)) return "当前工程无法一键撤销整轮修改，听审优化暂不可用。";
  if (phase === "listen") return "本次听审未完成，工程未应用修改。";
  return "优化未完成，请检查工程和模型连接。";
}
