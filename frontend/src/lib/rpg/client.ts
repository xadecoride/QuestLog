import { ProgressionCalculator, type LevelProgress, type ProgressionKind } from "../domain/progression";

export type ProgressionInput = { kind: ProgressionKind; total: number };
type Pending = { values: ProgressionInput[]; resolve: (values: LevelProgress[]) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

function validResult(value: LevelProgress, input: ProgressionInput) {
  return value && Object.keys(value).sort().join(",") === "level,progress,required,threshold,total"
    && [value.level, value.total, value.threshold, value.progress, value.required].every(Number.isSafeInteger)
    && value.level >= 1 && value.total === input.total && value.threshold >= 0 && value.progress >= 0
    && value.required > value.progress && value.total - value.threshold === value.progress;
}

export class ProgressionWorker {
  private worker: Worker | null = null;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private disposed = false;
  constructor(private readonly createWorker = () => new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })) {}

  calculate(values: ProgressionInput[]): Promise<LevelProgress[]> {
    if (this.disposed) return Promise.reject(new Error("PROGRESSION_CLOSED"));
    if (values.length > 50_000 || values.some((value) => (value.kind !== "global" && value.kind !== "stat") || !Number.isSafeInteger(value.total) || value.total < 0)) return Promise.reject(new Error("PROGRESSION_INVALID"));
    try {
      if (!this.worker) {
        this.worker = this.createWorker();
        this.worker.onerror = () => this.fail("PROGRESSION_WORKER_ERROR");
        this.worker.onmessageerror = () => this.fail("PROGRESSION_WORKER_ERROR");
        this.worker.onmessage = (event: MessageEvent<{ id: number; ok: boolean; values?: LevelProgress[]; code?: string }>) => {
          const reply = event.data;
          const pending = reply && this.pending.get(reply.id);
          if (!pending) { this.fail("PROGRESSION_WORKER_ERROR"); return; }
          clearTimeout(pending.timer);
          this.pending.delete(reply.id);
          if (reply.ok === true && Array.isArray(reply.values) && reply.values.length === pending.values.length && reply.values.every((value, index) => validResult(value, pending.values[index]!))) pending.resolve(reply.values);
          else pending.reject(new Error(reply.ok === false && reply.code === "PROGRESSION_INVALID" ? reply.code : "PROGRESSION_WORKER_ERROR"));
        };
      }
      const id = ++this.sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => this.fail("PROGRESSION_TIMEOUT"), 30_000);
        this.pending.set(id, { values: values.map((value) => ({ ...value })), resolve, reject, timer });
        try { this.worker!.postMessage({ id, values }); }
        catch { this.fail("PROGRESSION_WORKER_ERROR"); }
      });
    } catch { return Promise.reject(new Error("PROGRESSION_UNAVAILABLE")); }
  }

  private fail(code: string) {
    this.worker?.terminate();
    this.worker = null;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error(code)); }
    this.pending.clear();
  }
  dispose() { this.disposed = true; this.fail("PROGRESSION_CLOSED"); }
}

/**
 * Synchronous level snapshot for the vault economy view (atom 5.4.01).
 * The confirmed and optimistic totals are reported side by side so the HUD
 * can show the authoritative level from `confirmedXp` and the pending part
 * separately, mirroring the Dexie `economyView` split. Large totals still
 * belong in the Worker (`ProgressionWorker.calculate`).
 */
export function vaultLevelSnapshot(confirmedXp: number, totalXp: number, statConfirmed: Record<string, number>, statPending: Record<string, number>) {
  const calculator = new ProgressionCalculator();
  const stats: Record<string, { confirmed: LevelProgress; total: LevelProgress }> = {};
  for (const [statId, total] of Object.entries(statConfirmed)) {
    const pending = statPending[statId] ?? 0;
    stats[statId] = {
      confirmed: calculator.calculate("stat", total),
      total: calculator.calculate("stat", total + pending),
    };
  }
  for (const [statId, pending] of Object.entries(statPending)) {
    if (!(statId in stats)) {
      stats[statId] = {
        confirmed: calculator.calculate("stat", 0),
        total: calculator.calculate("stat", pending),
      };
    }
  }
  return {
    confirmed: calculator.calculate("global", confirmedXp),
    total: calculator.calculate("global", totalXp),
    stats,
  };
}
