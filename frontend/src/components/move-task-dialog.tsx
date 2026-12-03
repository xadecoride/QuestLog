import { useState, type ReactNode } from "react";
import type { Task, EntityMap, Placement } from "@/lib/domain/contracts";
import type { LocalCommands } from "@/lib/application/commands";
import { comparePosition, samePlacement } from "@/lib/domain/position";
import { errorMessage } from "@/lib/ui-errors";
import { EditorDialog } from "./ui/editor-dialog";
import { SelectField } from "./ui/field";
import { Button } from "./ui/button";

export function MoveTaskDialog({ task, tasks, projects, sections, commands, busy, run, onClose, onRestoreFocus, onMoved, storageIssue }: {
  task: Task; tasks: Task[]; projects: EntityMap["project"][]; sections: EntityMap["section"][];
  commands: LocalCommands; busy: boolean; run: <T>(command: () => Promise<T>) => Promise<T>;
  onClose: () => void; onRestoreFocus: () => void; onMoved: (task: Task) => void; storageIssue?: ReactNode;
}) {
  const [expected] = useState(task), [placement, setPlacement] = useState<Placement>({ project_id: task.project_id, section_id: task.section_id, parent_task_id: task.parent_task_id });
  const [anchorId, setAnchorId] = useState("end"), [error, setError] = useState("");
  const siblings = tasks.filter((item) => item.id !== task.id && !item.deleted_at && samePlacement(item, placement)).sort(comparePosition);
  const currentSiblings = tasks.filter((item) => !item.deleted_at && samePlacement(item, expected)).sort(comparePosition);
  const index = currentSiblings.findIndex((item) => item.id === task.id);
  const originalPlacement = { project_id: expected.project_id, section_id: expected.section_id, parent_task_id: expected.parent_task_id };
  const descendants = new Set([task.id]);
  for (let changed = true; changed;) { changed = false; for (const item of tasks) if (item.parent_task_id && descendants.has(item.parent_task_id) && !descendants.has(item.id)) { descendants.add(item.id); changed = true; } }
  function change(next: Placement) { setPlacement(next); setAnchorId("end"); setError(""); }
  async function move(target: Placement, anchor: Task | null, side: "before" | "after") {
    if (busy) return;
    try { setError(""); const moved = await run(() => commands.reorderTask(task.id, { expected, placement: target, anchor, side })); onMoved(moved); onClose(); }
    catch (failure) { setError(errorMessage(failure)); }
  }
  return <EditorDialog title="Переместить задачу" description={task.title} busy={busy} onClose={onClose} onRestoreFocus={onRestoreFocus}>
    {storageIssue}
    <p className="mb-3 text-xs text-muted-foreground">Подзадачи перемещаются вместе с родителем. Перетаскивание не требуется.</p>
    <div className="mb-4 flex gap-2"><Button variant="outline" disabled={busy || index < 1} onClick={() => void move(originalPlacement, currentSiblings[index - 1]!, "before")}>Выше</Button><Button variant="outline" disabled={busy || index < 0 || index >= currentSiblings.length - 1} onClick={() => void move(originalPlacement, currentSiblings[index + 1]!, "after")}>Ниже</Button></div>
    <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (!busy) void move(placement, siblings.find((item) => item.id === anchorId) ?? null, anchorId === "start" || siblings.some((item) => item.id === anchorId) ? "before" : "after"); }}>
      <SelectField label="Проект назначения" value={placement.project_id ?? "none"} disabled={busy} options={[{ value: "none", label: "Без проекта" }, ...projects.filter((item) => !item.deleted_at && !item.archived_at).map((item) => ({ value: item.id, label: item.title }))]} onChange={(value) => change({ project_id: value === "none" ? null : value, section_id: null, parent_task_id: null })} />
      <SelectField label="Раздел назначения" value={placement.section_id ?? "none"} disabled={busy} options={[{ value: "none", label: "Без раздела" }, ...sections.filter((item) => !item.deleted_at && item.project_id === placement.project_id).map((item) => ({ value: item.id, label: item.title }))]} onChange={(value) => change({ ...placement, section_id: value === "none" ? null : value })} />
      <SelectField label="Родитель назначения" value={placement.parent_task_id ?? "none"} disabled={busy} options={[{ value: "none", label: "Корневая задача" }, ...tasks.filter((item) => !descendants.has(item.id) && !item.deleted_at && item.project_id === placement.project_id).map((item) => ({ value: item.id, label: item.title }))]} onChange={(value) => change({ ...placement, parent_task_id: value === "none" ? null : value })} />
      <SelectField label="Позиция" value={anchorId} disabled={busy} options={[{ value: "start", label: "В начало" }, ...siblings.map((item) => ({ value: item.id, label: `Перед: ${item.title}` })), { value: "end", label: "В конец" }]} onChange={setAnchorId} />
      {error ? <p role="alert" className="text-xs text-red-300">{error}</p> : null}
      <Button type="submit" disabled={busy}>Переместить</Button>
    </form>
  </EditorDialog>;
}
