import type { WorkspaceDatabase } from "../db/database";
import { errorCodeSchema, queueSchema, syncMetaSchema, timestampSchema, uuidSchema, type QueueEntry } from "../domain/contracts";
import { DomainError } from "../domain/errors";

/** Durable state transitions only. No network, receipt processing or deletion. */
export class LocalOutbox {
  constructor(private readonly db: WorkspaceDatabase, private readonly deviceId: string, private readonly now: () => number = Date.now) {
    uuidSchema.parse(deviceId);
  }

  private transaction<T>(run: () => Promise<T>, mode: "r" | "rw" = "rw"): Promise<T> {
    return this.db.transaction(mode, this.db.sync_queue, this.db.sync_meta, async () => {
      const meta = syncMetaSchema.parse(await this.db.sync_meta.get(this.db.workspaceId));
      if (meta.workspace_id !== this.db.workspaceId || meta.device_id !== this.deviceId) throw new DomainError("WORKSPACE_MISMATCH");
      return run();
    });
  }

  private async require(id: string) {
    uuidSchema.parse(id);
    const raw = await this.db.sync_queue.get(id);
    if (!raw) throw new DomainError("NOT_FOUND");
    const entry = queueSchema.parse(raw);
    if (entry.workspace_id !== this.db.workspaceId || entry.device_id !== this.deviceId) throw new DomainError("WORKSPACE_MISMATCH");
    return entry;
  }

  private async save(entry: QueueEntry, patch: Partial<QueueEntry>): Promise<QueueEntry> {
    const updated = queueSchema.parse({ ...entry, ...patch,
      updated_at: new Date(Math.max(this.now(), Date.parse(entry.updated_at))).toISOString(),
    });
    await this.db.sync_queue.put(updated);
    return updated;
  }

  async ready(limit = 100): Promise<QueueEntry[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError("Limit must be 1–200");
    return this.transaction(async () => {
      const [entries, retries] = await Promise.all([
        this.db.sync_queue.where("[state+created_at]").between(["pending", ""], ["pending", "\uffff"]).toArray(),
        this.db.sync_queue.where("[state+created_at]").between(["retry", ""], ["retry", "\uffff"]).toArray(),
      ]);
      return [...entries, ...retries].map((entry) => queueSchema.parse(entry))
        .filter((entry) => entry.workspace_id === this.db.workspaceId && entry.device_id === this.deviceId &&
          (entry.next_retry_at === null || Date.parse(entry.next_retry_at) <= this.now()))
        .sort((a, b) => a.lww_stamp.wall_time_ms - b.lww_stamp.wall_time_ms ||
          a.lww_stamp.logical_counter - b.lww_stamp.logical_counter || a.id.localeCompare(b.id)).slice(0, limit);
    }, "r");
  }

  claim(id: string): Promise<QueueEntry> {
    return this.transaction(async () => {
      const entry = await this.require(id);
      if (!["pending", "retry"].includes(entry.state) || (entry.next_retry_at !== null && Date.parse(entry.next_retry_at) > this.now())) throw new DomainError("INVALID_STATE");
      return this.save(entry, { state: "sending", attempts: entry.attempts + 1, next_retry_at: null, last_error_code: null });
    });
  }

  retry(id: string, errorCode: string, nextRetryAt: string): Promise<QueueEntry> {
    errorCodeSchema.parse(errorCode); timestampSchema.parse(nextRetryAt);
    return this.transaction(async () => {
      const entry = await this.require(id);
      if (entry.state !== "sending") throw new DomainError("INVALID_STATE");
      return this.save(entry, { state: "retry", last_error_code: errorCode, next_retry_at: nextRetryAt });
    });
  }

  block(id: string, errorCode: string): Promise<QueueEntry> {
    errorCodeSchema.parse(errorCode);
    return this.transaction(async () => {
      const entry = await this.require(id);
      if (entry.state !== "sending") throw new DomainError("INVALID_STATE");
      return this.save(entry, { state: "blocked", last_error_code: errorCode, next_retry_at: null });
    });
  }

  unblock(id: string): Promise<QueueEntry> {
    return this.transaction(async () => {
      const entry = await this.require(id);
      if (entry.state !== "blocked") throw new DomainError("INVALID_STATE");
      return this.save(entry, { state: "retry", last_error_code: null, next_retry_at: null });
    });
  }

  /** Caller must own the future exclusive runner lease; never run during a live send. */
  recoverSending(): Promise<number> {
    return this.transaction(async () => {
      const entries = await this.db.sync_queue.where("[state+created_at]").between(["sending", ""], ["sending", "\uffff"]).toArray();
      for (const raw of entries) {
        const entry = await this.require(raw.id);
        await this.save(entry, { state: "retry", last_error_code: "INTERRUPTED", next_retry_at: null });
      }
      return entries.length;
    });
  }
}
