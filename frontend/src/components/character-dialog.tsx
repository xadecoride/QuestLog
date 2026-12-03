import { useState, type ReactNode } from "react";
import { LocalCommands } from "@/lib/application/commands";
import { type EntityMap } from "@/lib/domain/contracts";
import { errorMessage } from "@/lib/ui-errors";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { EditorDialog } from "./ui/editor-dialog";
import { InputField, SelectField } from "./ui/field";

type CommonProps = { commands: LocalCommands; busy: boolean; run: <T>(command: () => Promise<T>) => Promise<T>; onClose: () => void; onRestoreFocus: () => void; storageIssue?: ReactNode };

type Props = CommonProps & {
  stats: EntityMap["character_stat"][];
  preferences: { show_rpg: boolean; completion_feedback: boolean };
};

const palette = [{ value: "#A1A1AA", label: "Нейтральный" }, { value: "#C6855C", label: "Теплый" }, { value: "#B8A16C", label: "Янтарный" }];

function StatRow({ stat, commands, busy, run }: { stat: EntityMap["character_stat"] } & Pick<CommonProps, "commands" | "busy" | "run">) {
  const [title, setTitle] = useState(stat.title), [icon, setIcon] = useState(stat.icon), [color, setColor] = useState(stat.color);
  const [error, setError] = useState(""), [confirm, setConfirm] = useState(false);
  const dirty = title !== stat.title || icon !== stat.icon || color !== stat.color;
  async function act(command: () => Promise<unknown>, reset = false) {
    try { setError(""); await run(command); if (reset) { setConfirm(false); setTitle(stat.title); setIcon(stat.icon); setColor(stat.color); } } catch (failure) { setError(errorMessage(failure)); }
  }
  return (
    <div className="border-t py-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 basis-40"><InputField label={`${stat.title}${stat.deleted_at ? " (удалена)" : ""}`} value={title} onChange={(event) => setTitle(event.target.value)} maxLength={300} disabled={busy || !!stat.deleted_at} /></div>
        <span className="pb-2.5 font-mono text-[10px] text-muted-foreground" aria-hidden="true">{stat.key}</span>
        <div className="w-36"><SelectField label="Цвет" value={color} onChange={setColor} disabled={busy || !!stat.deleted_at} options={[...palette, ...(!palette.some((option) => option.value === color) ? [{ value: color, label: "Текущий цвет" }] : [])]} /></div>
        <div className="min-w-0 basis-40"><InputField label="Иконка" value={icon} onChange={(event) => setIcon(event.target.value)} maxLength={100} disabled={busy || !!stat.deleted_at} /></div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" className="max-sm:h-11" disabled={busy || !!stat.deleted_at || !dirty} onClick={() => void act(() => commands.update("character_stat", stat.id, { title, icon, color }), true)}>Сохранить</Button>
        {stat.deleted_at ? <Button variant="outline" size="sm" className="max-sm:h-11" disabled={busy} onClick={() => void act(() => commands.restore("character_stat", stat.id, { expected_deleted_at: stat.deleted_at, tombstone_sync_version: stat.sync_version }), true)}>Вернуть</Button>
          : confirm ? <><span className="text-xs text-muted-foreground">Удалить без связанных задач?</span><Button variant="secondary" size="sm" className="max-sm:h-11" disabled={busy || dirty} onClick={() => void act(() => commands.delete("character_stat", stat.id), true)}>Подтвердить</Button><Button variant="ghost" size="sm" className="max-sm:h-11" onClick={() => setConfirm(false)}>Отмена</Button></>
          : <Button variant="ghost" size="sm" className="max-sm:h-11" disabled={busy || dirty} onClick={() => setConfirm(true)}>Удалить</Button>}
      </div>
      <p className="mt-1.5 font-mono text-[10px] text-muted-foreground" aria-label={`Подтвержденный опыт: ${stat.xp_total}`}>{stat.xp_total} XP подтверждено</p>
      {error ? <p role="alert" className="mt-2 text-xs text-red-300">{error}</p> : null}
    </div>
  );
}

export function CharacterDialog({ commands, busy, run, onClose, onRestoreFocus, storageIssue, stats, preferences }: Props) {
  const [key, setKey] = useState(""), [title, setTitle] = useState(""), [error, setError] = useState("");
  const [showRpg, setShowRpg] = useState(preferences.show_rpg), [feedback, setFeedback] = useState(preferences.completion_feedback);
  const dirty = key.trim().length > 0 || title.trim().length > 0;
  async function create() {
    try {
      setError("");
      await run(() => commands.create("character_stat", { key: key.trim(), title: title.trim() }));
      setKey(""); setTitle("");
    } catch (failure) { setError(errorMessage(failure)); }
  }
  return (
    <EditorDialog title="Персонаж и RPG" description="Уровни и XP подтверждает сервер. Изменение названий не переносит прошлый опыт." dirty={dirty} busy={busy} onClose={onClose} onRestoreFocus={onRestoreFocus} storageIssue={storageIssue}>
      <div className="space-y-3 border-b pb-4">
        <h2 className="text-[11px] text-muted-foreground">Настройки RPG</h2>
        <label className="flex min-h-8 items-center gap-2 text-xs max-sm:min-h-11"><Checkbox checked={showRpg} onCheckedChange={(checked) => { setShowRpg(!!checked); void run(() => commands.setUiPreferences({ show_rpg: !!checked })).catch(() => {}); }} />Показывать HUD персонажа и награды</label>
        <label className="flex min-h-8 items-center gap-2 text-xs max-sm:min-h-11"><Checkbox checked={feedback} onCheckedChange={(checked) => { setFeedback(!!checked); void run(() => commands.setUiPreferences({ completion_feedback: !!checked })).catch(() => {}); }} />Короткая подсветка при выполнении</label>
        <p className="text-[11px] text-muted-foreground">RPG-off скрывает HUD и награды визуально; начисления и синхронизация продолжают работать. Данные не удаляются.</p>
      </div>
      <div className="space-y-3 pt-4">
        <div className="flex items-center justify-between">
          <h2 className="text-[11px] text-muted-foreground">Характеристики</h2>
          <Button variant="outline" size="sm" className="max-sm:h-11" disabled={busy} onClick={() => void run(() => commands.createRecommendedStats()).catch(() => {})}>Добавить рекомендуемые пять</Button>
        </div>
        {stats.length ? stats.map((stat) => <StatRow key={stat.id} stat={stat} commands={commands} run={run} busy={busy} />) : <p className="text-xs text-muted-foreground">Характеристик пока нет. Создайте свои или добавьте рекомендуемые.</p>}
        <form className="space-y-2 border-t pt-3" onSubmit={(event) => { event.preventDefault(); if (!dirty || busy) return; void create(); }}>
          <div className="grid grid-cols-2 gap-3 max-[380px]:grid-cols-1">
            <InputField label="Ключ (латиница)" value={key} onChange={(event) => setKey(event.target.value)} maxLength={32} placeholder="int" pattern="[a-z][a-z0-9_]*" required disabled={busy} />
            <InputField label="Название" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={300} required disabled={busy} />
          </div>
          <Button type="submit" variant="outline" className="max-sm:h-11" disabled={busy || !dirty}>Создать характеристику</Button>
        </form>
        {error ? <p role="alert" className="border border-red-400/40 p-2 text-xs text-red-300">{error}</p> : null}
      </div>
    </EditorDialog>
  );
}
