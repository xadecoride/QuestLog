import { describe, expect, it } from "vitest";
import { createSchemas, dateSchema, entityBaseSchema, entityJsonSchema, prioritySchema, revisionSchema, taskSchema, timezoneSchema, updateSchemas, uuidSchema } from "./contracts";
import { newId } from "./ids";

describe("strict contracts", () => {
  it("generates UUIDv7 and preserves large string revisions", () => {
    expect(uuidSchema.parse(newId())).toBeTypeOf("string");
    expect(revisionSchema.parse("900719925474099312345")).toBe("900719925474099312345");
    for (const value of [1, "01", "-1", "1.5", "1e3", ""]) expect(revisionSchema.safeParse(value).success).toBe(false);
  });

  it("checks calendar dates, leap years, timezone and enum values", () => {
    expect(dateSchema.parse("2028-02-29")).toBe("2028-02-29");
    for (const value of ["2026-02-29", "2026-04-31", "2026-13-01", "2026-1-1"]) expect(dateSchema.safeParse(value).success).toBe(false);
    expect(timezoneSchema.parse("Europe/Moscow")).toBe("Europe/Moscow");
    expect(timezoneSchema.safeParse("Mars/Olympus").success).toBe(false);
    expect(timezoneSchema.safeParse("+03:00").success).toBe(false);
    expect(prioritySchema.safeParse("urgent").success).toBe(false);
  });

  it("rejects unknown, immutable, status, placement and economic patch fields", () => {
    for (const field of ["id", "workspace_id", "sync_version", "status", "completed_at", "gold_balance", "xp_total", "project_id", "parent_task_id", "deleted_at"]) {
      expect(updateSchemas.task.safeParse({ [field]: null }).success).toBe(false);
    }
    expect(createSchemas.task.parse({ title: "  Написать тесты  " }).title).toBe("Написать тесты");
    expect(createSchemas.task.safeParse({ title: "  " }).success).toBe(false);
    expect(createSchemas.task.safeParse({ title: "x".repeat(301) }).success).toBe(false);
    expect(createSchemas.task.safeParse({ title: "x", recurrence: {} }).success).toBe(false);
    expect(createSchemas.task.safeParse({ title: "x", stat_id: newId() }).success).toBe(true);
    expect(createSchemas.task.safeParse({ title: "x", stat_id: "invalid" }).success).toBe(false);
    const tag = newId();
    expect(createSchemas.task.safeParse({ title: "x", tag_ids: [tag, tag] }).success).toBe(false);
  });

  it("checks whole task invariants, not only partial input", () => {
    const base = entityBaseSchema.parse({ id: newId(), workspace_id: `local:${newId()}`, updated_by_device_id: newId(),
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(), deleted_at: null, sync_version: "0" });
    const task = { ...base, ...createSchemas.task.parse({ title: "Task" }), sort_key: "a0", status: "open", completed_at: null };
    expect(taskSchema.safeParse(task).success).toBe(true);
    expect(taskSchema.safeParse({ ...task, due_date: "2026-11-25", due_at: "2026-11-25T18:00:00+03:00" }).success).toBe(false);
    expect(taskSchema.safeParse({ ...task, status: "completed" }).success).toBe(false);
  });

  it.each(["task", "project", "section", "tag", "character_stat"] as const)("exports strict JSON Schema for %s", (kind) => {
    const schema = entityJsonSchema(kind);
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toContain("workspace_id");
  });
});
