import { describe, expect, it } from "vitest";
import { createSchemas, taskSchema, type Task } from "./domain/contracts";
import { newId } from "./domain/ids";
import { effectiveDeadline, isOverdue, localDay } from "./domain/task-dates";
import { flattenTree, visibleTasks } from "./ui-workspace";
import { markdownLines, safeLink, toggleMarkdownCheck } from "./markdown";

function task(input: Partial<Task> = {}): Task {
  const id = newId(), now = "2026-11-25T12:00:00.000Z";
  return taskSchema.parse({ ...createSchemas.task.parse({ title: "Task" }), id, workspace_id: `local:${newId()}`, created_at: now, updated_at: now, deleted_at: null, sync_version: "0", updated_by_device_id: newId(), status: "open", completed_at: null, sort_key: id, ...input });
}
describe("1.3 views and safe Markdown subset", () => {
  it("uses task-local calendar days, including opposite sides of UTC midnight", () => {
    const now = Date.parse("2026-11-25T23:30:00Z");
    expect(localDay(now, "Europe/Moscow")).toBe("2026-11-26");
    expect(localDay(now, "America/Los_Angeles")).toBe("2026-11-25");
    const one = task({ scheduled_date: "2026-11-26", timezone: "Europe/Moscow" });
    const two = task({ scheduled_date: "2026-11-25", timezone: "America/Los_Angeles" });
    expect(visibleTasks([one, two], [], "today", null, true, now)).toHaveLength(2);
  });
  it("inherits the nearest deadline with its timezone; own deadline overrides, no fake due-today inclusion", () => {
    const parent = task({ due_date: "2026-11-25", timezone: "Europe/Moscow" });
    const child = task({ parent_task_id: parent.id });
    const byId = new Map([parent, child].map((item) => [item.id, item]));
    expect(effectiveDeadline(child, byId)?.timezone).toBe("Europe/Moscow");
    expect(isOverdue(child, byId, Date.parse("2026-11-25T22:00:00Z"))).toBe(true);
    expect(isOverdue(child, byId, Date.parse("2026-11-25T10:00:00Z"))).toBe(false);
    expect(effectiveDeadline({ ...child, due_at: "2026-11-27T12:00:00Z" }, byId)?.due_at).toBe("2026-11-27T12:00:00Z");
  });
  it("excludes completed/deleted from inbox, preserves visible descendants of filtered parents, deterministic ties", () => {
    const parent = task({ status: "completed", completed_at: "2026-11-25T12:00:00Z" });
    const child = task({ parent_task_id: parent.id, sort_key: "same" });
    const other = task({ sort_key: "same" });
    const removed = task({ deleted_at: "2026-11-25T12:00:00Z" });
    const visible = visibleTasks([removed, other, child, parent], [], "inbox", null, true, Date.now());
    expect(visible.map((item) => item.id)).toEqual([child, other].sort((a, b) => a.id.localeCompare(b.id)).map((item) => item.id));
    expect(flattenTree(visible).every((row) => row.depth === 0)).toBe(true);
    expect(flattenTree([child, parent]).map((row) => row.depth)).toEqual([0, 1]);
    expect(visibleTasks([removed], [], "trash", null, true, Date.now())).toEqual([removed]);
  });
  it("Markdown check toggles only real checks, not fenced code; links reject scripts/control chars", () => {
    const source = "# Header\n- [ ] Real\n```md\n- [ ] Code\n```\n<img src=x onerror=alert(1)>";
    expect(markdownLines(source).filter((line) => line.kind === "check")).toHaveLength(1);
    expect(toggleMarkdownCheck(source, 1)).toContain("- [x] Real");
    expect(toggleMarkdownCheck(source, 3)).toBe(source);
    for (const url of ["javascript:alert(1)", "data:text/html,x", "//example.com", "https://x\n.test", "https://"]) expect(safeLink(url)).toBeNull();
    expect(safeLink("https://example.com/path")).toBe("https://example.com/path");
  });
});
