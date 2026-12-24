import { useEffect, useMemo, useRef } from "react";
import { DndContext, KeyboardSensor, MeasuringStrategy, MouseSensor, TouchSensor, closestCenter, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { TaskRow, type TaskRowProps } from "./task-row";
import { samePlacement } from "@/lib/domain/position";
import type { Task } from "@/lib/domain/contracts";

function SortableRow({ row, enabled }: { row: TaskRowProps; enabled: boolean }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: row.task.id, disabled: !enabled || !row.draggable || row.disabled || row.editing });
  return <TaskRow {...row} register={(node) => { setNodeRef(node); row.register(node); }} dragHandle={enabled && row.draggable && !row.disabled && !row.editing ? { ...attributes, ...listeners, ref: setActivatorNodeRef } : undefined} style={{ transform: CSS.Transform.toString(transform), transition: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "none" : transition, position: "relative", zIndex: isDragging ? 1 : undefined }} />;
}
export function SortableTaskList({ rows, enabled, onReorder, onDragging }: { rows: TaskRowProps[]; enabled: boolean; onReorder: (task: Task, anchor: Task, side: "before" | "after") => void; onDragging: (value: boolean) => void }) {
  const snapshot = useRef<{ task: Task; anchors: Task[] } | null>(null);
  const rowsRef = useRef(rows);
  useEffect(() => { rowsRef.current = rows; }, [rows]);
  // Stable sensor descriptors: onDragStart sets `dragging=true`, re-rendering
  // the whole list. Fresh sensor instances mid-drag made keyboard coordinates
  // resolve against stale rects; memoized options keep the active sensor alive.
  const mouseOptions = useMemo(() => ({ activationConstraint: { distance: 8 } }), []);
  const touchOptions = useMemo(() => ({ activationConstraint: { delay: 250, tolerance: 5 } }), []);
  const keyboardOptions = useMemo(() => ({ coordinateGetter: sortableKeyboardCoordinates }), []);
  const sensors = useSensors(
    useSensor(MouseSensor, mouseOptions),
    useSensor(TouchSensor, touchOptions),
    useSensor(KeyboardSensor, keyboardOptions),
  );
  return <DndContext measuring={{ droppable: { strategy: MeasuringStrategy.Always } }} sensors={sensors} collisionDetection={(args) => {
    const task = snapshot.current?.task ?? rowsRef.current.find((row) => row.task.id === args.active.id)?.task;
    return closestCenter({ ...args, droppableContainers: args.droppableContainers.filter((container) => {
      if (container.id === args.active.id) return false;
      const row = rowsRef.current.find((item) => item.task.id === container.id);
      return !!row?.draggable && !!task && samePlacement(task, row.task);
    }) });
  }} accessibility={{ container: document.body, screenReaderInstructions: { draggable: "Пробел — начать перенос, стрелки — позиция, пробел — сохранить, Escape — отменить. Кнопка Переместить открывает альтернативное меню." } }} onDragStart={({ active }) => { const task = rowsRef.current.find((row) => row.task.id === active.id)?.task; snapshot.current = task ? { task, anchors: rowsRef.current.map((row) => row.task) } : null; onDragging(true); }} onDragCancel={() => { snapshot.current = null; onDragging(false); }} onDragEnd={({ over }) => {
    const saved = snapshot.current, task = saved?.task, anchor = saved?.anchors.find((item) => item.id === over?.id);
    snapshot.current = null; onDragging(false);
    if (!task || !anchor || task.id === anchor.id || !samePlacement(task, anchor)) return;
    const from = saved!.anchors.findIndex((item) => item.id === task.id), to = saved!.anchors.findIndex((item) => item.id === anchor.id);
    onReorder(task, anchor, from < to ? "after" : "before");
  }}><SortableContext items={rows.map((row) => row.task.id)} strategy={verticalListSortingStrategy}>{rows.map((row) => <SortableRow key={row.task.id} row={row} enabled={enabled} />)}</SortableContext></DndContext>;
}
