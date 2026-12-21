export const MAX_PENDING_TAKES = 3;

export interface VocalTakeEntry {
  readonly takeId: string;
  readonly stagedToken: string;
  readonly previewUrl: string;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  readonly frames: number;
  readonly durationSec: number;
  readonly sha256: string;
  readonly peakDb: number;
  readonly takeNumber: number;
  readonly label: string;
  readonly status: "pending" | "commit-failed" | "committed";
}

type FinishedTake = Omit<VocalTakeEntry, "takeNumber" | "label" | "status">;

export interface VocalTakeCommitOptions {
  trackId: string | null;
  expectedRevision: number;
  startBeat?: number;
  startSample?: number;
  latencySamples?: number;
}

export interface VocalTakeCommitRequest extends VocalTakeCommitOptions {
  takeId: string;
  stagedToken: string;
}

export interface VocalTakeCommitResult {
  track_id: string;
  region_id: string;
  undo_track_id?: string;
  revision?: number;
  history_groups?: { undo_group_ids: string[]; redo_group_ids: string[] };
}

export interface VocalTakeSessionHost<Result extends VocalTakeCommitResult = VocalTakeCommitResult> {
  commitTake(taskId: string, input: VocalTakeCommitRequest): Promise<Result>;
  discardTake(taskId: string, takeId: string): Promise<void>;
}

type TakeError = Readonly<{ takeId: string; message: string }>;

export interface VocalTakeSessionState {
  readonly takes: readonly VocalTakeEntry[];
  readonly selectedTakeId: string | null;
  readonly auditioningTakeId: string | null;
  readonly committedTakeId: string | null;
  readonly status: "idle" | "ready" | "committing" | "discarding" | "committed" | "error";
  readonly commitError: (TakeError & Readonly<{ uncertain: boolean }>) | null;
  readonly discardErrors: readonly TakeError[];
}

function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const message = "message" in error && typeof error.message === "string" ? error.message : "";
    if ("code" in error && typeof error.code === "string" && !message.includes(error.code)) {
      return message ? `${error.code}: ${message}` : error.code;
    }
    if (message) return message;
  }
  return String(error);
}

/** One recording bar's staged takes for a single task. The UI plays the active preview URL. */
export class VocalTakeSession<Result extends VocalTakeCommitResult = VocalTakeCommitResult> {
  private readonly taskId: string;
  private readonly host: VocalTakeSessionHost<Result>;
  private readonly listeners = new Set<() => void>();
  private readonly seenTakeIds = new Set<string>();
  private nextTakeNumber = 1;
  private state: VocalTakeSessionState = Object.freeze({
    takes: Object.freeze([]), selectedTakeId: null, auditioningTakeId: null,
    committedTakeId: null, status: "idle", commitError: null, discardErrors: Object.freeze([]),
  });

  constructor(taskId: string, host: VocalTakeSessionHost<Result>) {
    this.taskId = taskId;
    this.host = host;
  }

  getState = (): VocalTakeSessionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  canAddTake(): boolean {
    return !this.isBusy() && this.state.committedTakeId === null && !this.state.commitError?.uncertain
      && this.state.takes.length < MAX_PENDING_TAKES;
  }

  addTake(take: FinishedTake): boolean {
    if (!this.canAddTake() || this.seenTakeIds.has(take.takeId)) return false;
    this.seenTakeIds.add(take.takeId);
    const takeNumber = this.nextTakeNumber++;
    const entry: VocalTakeEntry = Object.freeze({ ...take, takeNumber, label: `Take ${takeNumber}`, status: "pending" });
    this.update({
      takes: Object.freeze([...this.state.takes, entry]),
      selectedTakeId: entry.takeId,
      auditioningTakeId: null,
      status: this.state.status === "error" ? "error" : "ready",
    });
    return true;
  }

  selectTake(takeId: string): boolean {
    if (this.isBusy() || this.state.committedTakeId !== null || !this.findTake(takeId)) return false;
    if (takeId !== this.state.selectedTakeId) this.update({ selectedTakeId: takeId, auditioningTakeId: null });
    return true;
  }

  setAuditioningTake(takeId: string | null): boolean {
    if (this.isBusy() || this.state.committedTakeId !== null) return false;
    if (takeId !== null && !this.findTake(takeId)) return false;
    if (takeId !== this.state.auditioningTakeId) this.update({ auditioningTakeId: takeId });
    return true;
  }

  async commitSelectedTake(options: VocalTakeCommitOptions): Promise<Result> {
    if (this.isBusy()) throw new Error("recording_take_session_busy");
    if (this.state.committedTakeId !== null) throw new Error("recording_take_already_committed");
    // An uncertain write may already have placed a take on the timeline.
    if (this.state.commitError?.uncertain) throw new Error("recording_commit_uncertain");
    const take = this.findTake(this.state.selectedTakeId);
    if (!take) throw new Error("recording_take_not_selected");
    if (take.status !== "pending") throw new Error("recording_take_already_submitted");

    const { trackId, expectedRevision, startBeat, startSample, latencySamples } = options;
    if (startBeat !== undefined && startSample !== undefined) throw new Error("recording_take_position_conflict");
    const request: VocalTakeCommitRequest = { takeId: take.takeId, stagedToken: take.stagedToken, trackId, expectedRevision };
    if (startBeat !== undefined) request.startBeat = startBeat;
    if (startSample !== undefined) request.startSample = startSample;
    if (latencySamples !== undefined) request.latencySamples = latencySamples;

    this.update({ status: "committing", auditioningTakeId: null, commitError: null });
    let imported: Result;
    try {
      imported = await this.host.commitTake(this.taskId, request);
    } catch (error) {
      const message = errorMessage(error);
      const commitError = Object.freeze({ takeId: take.takeId, message, uncertain: /\brecording_commit_uncertain\b/.test(message) });
      const takes = this.state.takes.map(entry => entry === take ? Object.freeze({ ...entry, status: "commit-failed" as const }) : entry);
      this.update({ takes: Object.freeze(takes), status: "error", commitError });
      throw error;
    }

    await this.finishDiscard(this.state.takes.filter(entry => entry !== take), take.takeId);
    return imported;
  }

  async discardTake(takeId: string): Promise<void> {
    if (this.isBusy()) throw new Error("recording_take_session_busy");
    const take = this.findTake(takeId);
    if (take && take.status !== "committed") await this.discard([take]);
  }

  async discardAll(): Promise<void> {
    if (this.isBusy()) throw new Error("recording_take_session_busy");
    const takes = this.state.takes.filter(take => take.status !== "committed");
    if (takes.length > 0) await this.discard(takes);
  }

  private async discard(takes: readonly VocalTakeEntry[]): Promise<void> {
    const auditioningTakeId = this.state.auditioningTakeId;
    const stopsAudition = takes.some(take => take.takeId === auditioningTakeId);
    this.update({ status: "discarding", auditioningTakeId: stopsAudition ? null : auditioningTakeId });
    const errors = await this.finishDiscard(takes, this.state.committedTakeId);
    if (errors.length > 0) throw new Error(`recording_discard_failed: ${errors.map(error => error.message).join(", ")}`);
  }

  private async finishDiscard(takes: readonly VocalTakeEntry[], committedTakeId: string | null): Promise<readonly TakeError[]> {
    const removed = new Set<string>();
    const attempted = new Set<string>();
    const errors: TakeError[] = [];
    for (const { takeId } of takes) {
      attempted.add(takeId);
      try {
        await this.host.discardTake(this.taskId, takeId);
        removed.add(takeId);
      } catch (error) {
        errors.push(Object.freeze({ takeId, message: errorMessage(error) }));
      }
    }

    const remaining = this.state.takes.filter(take => !removed.has(take.takeId)).map(take => {
      if (take.takeId === committedTakeId && take.status !== "committed") {
        return Object.freeze({ ...take, status: "committed" as const });
      }
      return take;
    });
    const discardErrors = Object.freeze([...this.state.discardErrors.filter(error => !attempted.has(error.takeId)), ...errors]);
    let { commitError, selectedTakeId } = this.state;
    if (commitError && !commitError.uncertain && removed.has(commitError.takeId)) commitError = null;
    if (selectedTakeId !== null && removed.has(selectedTakeId)) selectedTakeId = remaining.at(-1)?.takeId ?? null;
    let status: VocalTakeSessionState["status"] = remaining.length ? "ready" : "idle";
    if (commitError || discardErrors.length > 0) status = "error";
    if (committedTakeId !== null) status = "committed";
    this.update({ takes: Object.freeze(remaining), selectedTakeId, committedTakeId, status, commitError, discardErrors });
    return errors;
  }

  private findTake(takeId: string | null): VocalTakeEntry | undefined {
    return this.state.takes.find(take => take.takeId === takeId);
  }

  private isBusy(): boolean {
    return this.state.status === "committing" || this.state.status === "discarding";
  }

  private update(changes: Partial<VocalTakeSessionState>): void {
    this.state = Object.freeze({ ...this.state, ...changes });
    for (const listener of this.listeners) listener();
  }
}
