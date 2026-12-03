import type { EntityType, ScheduleRevision } from "./contracts";
import { DomainError } from "./errors";

export type OwnerType = "task" | "habit";

// Canonical local wall-clock second in the given IANA zone. Uses Intl rather
// than UTC arithmetic so DST offsets do not move the calendar boundary.
export function localBoundary(tzid: string, milliseconds: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tzid, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(milliseconds));
  const part = (type: string) => parts.find((value) => value.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}:${part("second")}`;
}

// A new revision may only govern occurrences from this boundary forward.
export function nextEffectiveFrom(dtstartLocal: string, tzid: string, nowMs: number): string {
  const now = localBoundary(tzid, nowMs);
  return now > dtstartLocal ? now : dtstartLocal;
}

export function revisionOf(ownerType: OwnerType, ownerId: string, workspaceId: string, recurrence: { dtstart_local: string; tzid: string; rrule: string; schedule_revision_id: string }, effectiveFrom: string, id: string, createdAt: string): ScheduleRevision {
  return {
    id, workspace_id: workspaceId, owner_type: ownerType, owner_id: ownerId,
    dtstart_local: recurrence.dtstart_local, tzid: recurrence.tzid, rrule: recurrence.rrule,
    effective_from: effectiveFrom, created_at: createdAt, sync_version: "0",
  } as ScheduleRevision;
}

// Immutable history of the superseded revision must stay strictly before the
// successor boundary; silently rewriting accepted occurrences is not allowed.
export function assertRevisionBoundary(records: { scheduled_local_at: string }[], effectiveFrom: string) {
  if (records.some((record) => record.scheduled_local_at >= effectiveFrom)) throw new DomainError("SCHEDULE_OVERLAP");
}

export function ownerTable(ownerType: OwnerType): EntityType {
  return ownerType;
}
