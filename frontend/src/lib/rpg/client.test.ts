import { afterEach, describe, expect, it, vi } from "vitest";
import { ProgressionWorker } from "./client";

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: Worker["onerror"] = null;
  onmessageerror: Worker["onmessageerror"] = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  reply(data: unknown) { this.onmessage?.({ data } as MessageEvent); }
}
const progress = { level: 2, total: 100, threshold: 100, progress: 0, required: 283 };
afterEach(() => vi.useRealTimers());

describe("off-thread progression boundary", () => {
  it("posts totals without computing levels on the caller, and maps out-of-order replies", async () => {
    const fake = new FakeWorker(); const client = new ProgressionWorker(() => fake as unknown as Worker);
    const first = client.calculate([{ kind: "global", total: 100 }]);
    const second = client.calculate([{ kind: "global", total: 0 }]);
    expect(fake.postMessage).toHaveBeenNthCalledWith(1, { id: 1, values: [{ kind: "global", total: 100 }] });
    fake.reply({ id: 2, ok: true, values: [{ ...progress, level: 1, total: 0, threshold: 0, required: 100 }] });
    fake.reply({ id: 1, ok: true, values: [progress] });
    expect(await first).toEqual([progress]); expect((await second)[0]?.level).toBe(1);
    client.dispose(); expect(fake.terminate).toHaveBeenCalledOnce();
  });

  it("rejects corrupt replies, invalid inputs and unavailable Worker without fallback", async () => {
    const fake = new FakeWorker(); const client = new ProgressionWorker(() => fake as unknown as Worker);
    const result = client.calculate([{ kind: "global", total: 100 }]);
    fake.reply({ id: 1, ok: true, values: [{ ...progress, progress: -1 }] });
    await expect(result).rejects.toThrow("PROGRESSION_WORKER_ERROR");
    await expect(client.calculate([{ kind: "stat", total: 0.5 }])).rejects.toThrow("PROGRESSION_INVALID");
    client.dispose();
    await expect(client.calculate([])).rejects.toThrow("PROGRESSION_CLOSED");
    await expect(new ProgressionWorker(() => { throw new Error("denied"); }).calculate([])).rejects.toThrow("PROGRESSION_UNAVAILABLE");
  });

  it("terminates timed-out or disposed work and never leaves pending promises", async () => {
    vi.useFakeTimers();
    const fake = new FakeWorker(); const client = new ProgressionWorker(() => fake as unknown as Worker);
    const result = client.calculate([{ kind: "stat", total: Number.MAX_SAFE_INTEGER }]);
    const check = expect(result).rejects.toThrow("PROGRESSION_TIMEOUT");
    vi.advanceTimersByTime(30_000); await check;
    const next = client.calculate([]); const closed = expect(next).rejects.toThrow("PROGRESSION_CLOSED");
    client.dispose(); await closed;
    expect(fake.terminate).toHaveBeenCalledTimes(2);
  });
});
