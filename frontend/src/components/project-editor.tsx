import { useState, type ReactNode } from "react";
import type { LocalCommands } from "@/lib/application/commands";
import type { EntityMap } from "@/lib/domain/contracts";
import { errorMessage } from "@/lib/ui-errors";
import { Button } from "./ui/button";
import { EditorDialog } from "./ui/editor-dialog";
import { InputField, SelectField, TextField } from "./ui/field";

export type CommandRunner = <T>(command: () => Promise<T>) => Promise<T>;
type CommonProps = { commands: LocalCommands; busy: boolean; run: CommandRunner; onClose: () => void; onRestoreFocus: () => void; storageIssue?: ReactNode };

function EntityTitleRow({ item, kind, commands, busy, run, onDirty, stats }: { item: EntityMap["section"] | EntityMap["tag"]; kind: "section" | "tag"; onDirty: (id: string, dirty: boolean) => void; stats?: EntityMap["character_stat"][] } & Pick<CommonProps, "commands" | "busy" | "run">) {
  const [draft, setDraft] = useState<string | null>(null), [error, setError] = useState(""), [confirm, setConfirm] = useState(false);
  const [defaultStat, setDefaultStat] = useState(kind === "tag" ? (item as EntityMap["tag"]).default_stat_id ?? "none" : "none");
  const title = draft ?? item.title;
  async function act(command: () => Promise<unknown>) {
    try { setError(""); await run(command); setConfirm(false); setDraft(null); onDirty(item.id, false); } catch (failure) { setError(errorMessage(failure)); }
  }
  return <div className="border-t py-3">
    <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); if (busy || item.deleted_at || title === item.title) return; void act(() => commands.update(kind, item.id, { title })); }}>
      <div className="min-w-0 flex-1"><InputField label={`${kind === "tag" ? "Тег" : "Раздел"}: ${item.title}${item.deleted_at ? " (удален)" : ""}`} value={title} onChange={(event) => { setDraft(event.target.value); onDirty(item.id, event.target.value !== item.title); }} maxLength={300} disabled={busy || !!item.deleted_at} required /></div>
      {item.deleted_at ? <Button variant="outline" disabled={busy} onClick={() => void act(() => commands.restore(kind, item.id, { expected_deleted_at: item.deleted_at, tombstone_sync_version: item.sync_version }))} className="max-sm:h-11">Вернуть</Button>
        : <><Button variant="outline" type="submit" disabled={busy || title === item.title} className="max-sm:h-11">Сохранить</Button><Button variant="ghost" disabled={busy || title !== item.title} onClick={() => setConfirm((value) => !value)} className="max-sm:h-11">Удалить</Button></>}
    </form>
    {confirm ? <div className="mt-2 flex flex-wrap items-center gap-2 text-xs"><span>Удалить «{item.title}» без связанных задач?</span><Button variant="secondary" disabled={busy || title !== item.title} onClick={() => void act(() => commands.delete(kind, item.id))}>Подтвердить</Button></div> : null}
    {error ? <p role="alert" className="mt-2 text-xs text-red-300">{error}</p> : null}
    {kind === "tag" && stats ? <div className="mt-2 w-full max-w-72"><SelectField label="Характеристика по умолчанию" value={defaultStat} onChange={(value) => { setDefaultStat(value); void act(() => commands.update("tag", item.id, { default_stat_id: value === "none" ? null : value })); }} options={[{ value: "none", label: "Авто (только XP)" }, ...stats.filter((stat) => !stat.deleted_at).map((stat) => ({ value: stat.id, label: `${stat.title} (${stat.key})` }))]} disabled={busy || !!item.deleted_at} /></div> : null}
  </div>;
}

function useDirtyRows() {
  const [ids, setIds] = useState<Set<string>>(() => new Set());
  return { dirty: ids.size > 0, onDirty: (id: string, dirty: boolean) => setIds((current) => {
    const next = new Set(current); if (dirty) next.add(id); else next.delete(id); return next;
  }) };
}

export function ProjectEditor({ project, sections, stats, onCreated, ...props }: CommonProps & { project: EntityMap["project"] | null; sections: EntityMap["section"][]; stats: EntityMap["character_stat"][]; onCreated: (project: EntityMap["project"]) => void }) {
  const [title, setTitle] = useState(project?.title ?? ""), [description, setDescription] = useState(project?.description ?? "");
  const [color, setColor] = useState(project?.color ?? "#A1A1AA"), [sectionTitle, setSectionTitle] = useState("");
  const [defaultStat, setDefaultStat] = useState(project?.default_stat_id ?? "none");
  const [error, setError] = useState(""), [confirm, setConfirm] = useState(false);
  const rows = useDirtyRows();
  const dirty = title !== (project?.title ?? "") || description !== (project?.description ?? "") || color !== (project?.color ?? "#A1A1AA") || defaultStat !== (project?.default_stat_id ?? "none");
  async function act(command: () => Promise<unknown>) {
    try { setError(""); await props.run(command); } catch (failure) { setError(errorMessage(failure)); }
  }
  return <EditorDialog {...props} title={project ? "Настройки проекта" : "Новый проект"} description="Архив сохраняет задачи, разделы и историю." dirty={dirty || !!sectionTitle || rows.dirty}>
    {error ? <p role="alert" className="mb-3 border border-red-400/40 p-2 text-xs text-red-300">{error}</p> : null}
    <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); if (props.busy || !dirty || rows.dirty || sectionTitle || project?.deleted_at) return; void act(async () => { const default_stat_id = defaultStat === "none" ? null : defaultStat; if (project) { await props.commands.update("project", project.id, { title, description, color, default_stat_id }); props.onClose(); } else { const created = await props.commands.create("project", { title, description, color, default_stat_id }); onCreated(created); props.onClose(); } }); }}>
      <fieldset disabled={props.busy || !!project?.deleted_at} className="space-y-3">
        <InputField label="Название проекта" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={300} required />
        <TextField label="Описание проекта" value={description} onChange={(event) => setDescription(event.target.value)} maxLength={20000} rows={3} />
        <SelectField label="Маркер проекта" value={color} onChange={setColor} options={[{ value: "#A1A1AA", label: "Нейтральный" }, { value: "#C6855C", label: "Теплый" }, { value: "#B8A16C", label: "Янтарный" }, ...(!["#A1A1AA", "#C6855C", "#B8A16C"].includes(color) ? [{ value: color, label: "Текущий цвет" }] : [])]} />
        <SelectField label="Характеристика по умолчанию" value={defaultStat} onChange={setDefaultStat} options={[{ value: "none", label: "Авто (тег/только XP)" }, ...stats.filter((stat) => !stat.deleted_at).map((stat) => ({ value: stat.id, label: `${stat.title} (${stat.key})` }))]} />
        <div className="flex justify-end"><Button type="submit" disabled={props.busy || !dirty || rows.dirty || !!sectionTitle} className="max-sm:h-11">{project ? "Сохранить проект" : "Создать проект"}</Button></div>
      </fieldset>
    </form>
    {project ? <div className="mt-4 space-y-3 border-t pt-3">
      {project.deleted_at ? <Button variant="outline" disabled={props.busy} onClick={() => void act(async () => { await props.commands.restore("project", project.id, { expected_deleted_at: project.deleted_at, tombstone_sync_version: project.sync_version }); props.onClose(); })}>Восстановить проект</Button>
        : <Button variant="outline" disabled={props.busy || dirty || rows.dirty || !!sectionTitle} onClick={() => void act(async () => { await props.commands.update("project", project.id, { archived_at: project.archived_at ? null : new Date().toISOString() }); props.onClose(); })}>{project.archived_at ? "Вернуть из архива" : "Архивировать проект"}</Button>}
      <h2 className="text-sm font-medium">Разделы</h2>
      {sections.filter((section) => section.project_id === project.id).map((section) => <EntityTitleRow key={section.id} item={section} kind="section" commands={props.commands} run={props.run} onDirty={rows.onDirty} busy={props.busy || !!project.archived_at || !!project.deleted_at} />)}
      {!project.archived_at && !project.deleted_at ? <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); void act(async () => { await props.commands.create("section", { title: sectionTitle, project_id: project.id }); setSectionTitle(""); }); }}><div className="min-w-0 flex-1"><InputField label="Название нового раздела" value={sectionTitle} onChange={(event) => setSectionTitle(event.target.value)} maxLength={300} disabled={props.busy} required /></div><Button type="submit" variant="outline" disabled={props.busy || !sectionTitle.trim()} className="max-sm:h-11">Добавить раздел</Button></form> : null}
      {!project.deleted_at ? <div className="border-t pt-3"><p className="mb-2 text-[11px] text-muted-foreground">Удаление возможно только без ссылок, включая удаленные задачи/разделы. Для сохранения структуры выберите архив.</p>{confirm ? <Button variant="secondary" disabled={props.busy || dirty || rows.dirty || !!sectionTitle} onClick={() => void act(async () => { await props.commands.delete("project", project.id); props.onClose(); })}>Подтвердить удаление проекта</Button> : <Button variant="ghost" disabled={props.busy || dirty || rows.dirty || !!sectionTitle} onClick={() => setConfirm(true)}>Удалить проект</Button>}</div> : null}
    </div> : null}
  </EditorDialog>;
}

export function TagEditor({ tags, stats, ...props }: CommonProps & { tags: EntityMap["tag"][]; stats: EntityMap["character_stat"][] }) {
  const [title, setTitle] = useState(""), [error, setError] = useState("");
  const rows = useDirtyRows();
  return <EditorDialog {...props} title="Теги" description="Снимите тег с задач перед удалением. Изменения сохраняются на устройстве." dirty={!!title || rows.dirty}>
    {error ? <p role="alert" className="mb-2 text-xs text-red-300">{error}</p> : null}
    <form className="mb-3 flex items-end gap-2" onSubmit={async (event) => { event.preventDefault(); try { setError(""); await props.run(() => props.commands.create("tag", { title })); setTitle(""); } catch (failure) { setError(errorMessage(failure)); } }}><div className="min-w-0 flex-1"><InputField label="Название нового тега" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={300} disabled={props.busy} required /></div><Button type="submit" disabled={props.busy || !title.trim()} className="max-sm:h-11">Создать тег</Button></form>
    {tags.map((tag) => <EntityTitleRow key={tag.id} item={tag} kind="tag" commands={props.commands} run={props.run} onDirty={rows.onDirty} busy={props.busy} stats={stats} />)}
  </EditorDialog>;
}
