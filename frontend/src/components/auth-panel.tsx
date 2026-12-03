import { useEffect, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { generateRoot, normalizeRoot, parseRootFile, ROOT_PREFIX, rootFile } from "@/lib/auth/crypto";
import { readRoot, saveRoot } from "@/lib/auth/credentials";
import { bootstrapRoot, permitsAuthOrigin } from "@/lib/auth/bootstrap";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";

const messages: Record<string, string> = {
  INVALID_ROOT: "Неверный ключ. Вставьте 43 символа Base64URL, 64 hex-символа или текст QR; файл должен быть копией ключа QuestLog.",
  ROOT_CONFLICT: "Для этого локального пространства уже сохранен другой ключ. Он не заменен. Откройте его или отдельное локальное пространство.",
  ROOT_STORAGE_ERROR: "Не удалось прочитать или сохранить ключ. Повторите проверку хранилища; локальные задачи не изменены.",
  UNAUTHORIZED: "Сервер отклонил ключ. Проверьте сервер и резервную копию; сохраненный ключ не удален.",
  HTTPS_REQUIRED: "Для передачи ключа нужен HTTPS или localhost. Запрос не выполнен.",
  ORIGIN_REJECTED: "Сервер отклонил origin. Проверьте настройки same-origin proxy.",
  RATE_LIMITED: "Слишком много запросов. Повторите через минуту.",
  STORAGE_UNAVAILABLE: "Хранилище сервера недоступно. Повторите позже; ключ и задачи сохранены.",
  INVALID_RESPONSE: "Ответ сервера не соответствует ключу или протоколу. Доступ не подтвержден.",
  TIMEOUT: "Сервер не ответил за 10 секунд. Повторите; ключ и задачи сохранены.",
  CANCELLED: "Проверка отменена. Сервер мог уже создать пустое пространство; повтор безопасен.",
};

export function AuthPanel({ localWorkspaceId, blocked, changed, onDirty, onBusy }: {
  localWorkspaceId: string; blocked: boolean; changed: boolean; onDirty: (value: boolean) => void; onBusy: (value: boolean) => void;
}) {
  const [attempt, setAttempt] = useState(0), [draft, setDraft] = useState<string | null>(null), [input, setInput] = useState("");
  const [confirmed, setConfirmed] = useState(false), [revealed, setRevealed] = useState(false), [qr, setQr] = useState("");
  const [working, setWorking] = useState(false), [checking, setChecking] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState("");
  const cancel = useRef<AbortController | null>(null), lock = useRef(false);
  const state = useLiveQuery(async () => { void attempt; try { return { record: await readRoot(localWorkspaceId), error: "" }; } catch { return { record: null, error: messages.ROOT_STORAGE_ERROR! }; } }, [localWorkspaceId, attempt]);
  const record = state?.record, master = draft ?? record?.master;
  const disabled = blocked || working || changed || !state || !!state.error;
  const dirty = !!draft || !!input;
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  useEffect(() => () => { cancel.current?.abort(); }, []);
  useEffect(() => { if (changed) cancel.current?.abort(); }, [changed]);
  async function act(action: () => Promise<void>) {
    if (disabled || lock.current) return;
    lock.current = true; setWorking(true); onBusy(true); setError(""); setMessage("");
    try { await action(); }
    catch (failure) { setError(messages[failure instanceof Error ? failure.message : ""] ?? "Операция не выполнена. Проверьте сеть, разрешение буфера обмена и доступ к серверу. Ключ и задачи не удалены."); }
    finally { lock.current = false; setWorking(false); setChecking(false); onBusy(false); cancel.current = null; }
  }
  function candidate(value: string) { setDraft(value); setInput(""); setConfirmed(false); setRevealed(false); setQr(""); }
  return <section className="space-y-3 border-b pb-4">
    <h2 className="text-sm">Доступ к серверу</h2>
    <p className="text-xs text-muted-foreground">Ключ дает полный доступ к серверному пространству. Нет пароля, восстановления через email или отзыва одного устройства. Потеря ключа и всех его копий необратима.</p>
    <p className="text-xs text-muted-foreground">Сохранение ключа и проверка доступа сами по себе не отправляют задачи. Синхронизация включается отдельно ниже. Обычная JSON-копия задач не содержит ключ.</p>
    {!permitsAuthOrigin(location.origin) ? <p role="alert" className="text-xs text-red-300">Нужен HTTPS или localhost; передача ключа отключена.</p> : null}
    {!state ? <p role="status" className="text-xs">Чтение ключа на устройстве…</p> : state.error ? <p role="alert" className="text-xs text-red-300">{state.error}</p> : record ? <p className="break-all font-mono text-[10px] text-muted-foreground">Серверное пространство: {record.workspace_id}</p> : <p className="text-xs">Ключ еще не сохранен.</p>}
    <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={disabled || !!record || !!draft} onClick={() => void act(async () => candidate(generateRoot()))}>Создать корневой ключ</Button><Button variant="ghost" disabled={working || blocked} onClick={() => setAttempt((value) => value + 1)}>Повторить чтение ключа</Button></div>
    <label className="block text-xs">Импорт корневого ключа<input type="password" autoComplete="off" spellCheck={false} maxLength={200} value={input} disabled={disabled} aria-invalid={!!error && error === messages.INVALID_ROOT} className="mt-2 h-11 w-full rounded-sm border bg-background px-3 font-mono text-xs" onChange={(event) => { setInput(event.target.value); setError(""); }} /></label>
    <Button variant="outline" disabled={disabled || !input} onClick={() => void act(async () => candidate(normalizeRoot(input)))}>Проверить вставленный ключ</Button>
    <label className="block text-xs">Выбрать файл ключа<input type="file" accept="application/json,.json" disabled={disabled} className="mt-2 block max-w-full text-xs file:mr-2 file:min-h-11 file:rounded-sm file:border file:bg-secondary file:px-3 file:text-foreground" onChange={(event) => {
      const file = event.target.files?.[0]; event.target.value = "";
      if (file) void act(async () => { if (file.size > 4096) throw new Error("INVALID_ROOT"); candidate(parseRootFile(await file.text())); });
    }} /></label>
    {master ? <div className="space-y-3 border-t pt-3">
      <p className="text-xs text-muted-foreground">Ключ хранится на устройстве без шифрования: XSS, расширения и очистка браузера могут его раскрыть или удалить. Сохраните отдельную копию в менеджере паролей или приватном защищенном файле. QR и буфер обмена тоже раскрывают секрет.</p>
      <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={disabled} onClick={() => { setRevealed((value) => !value); setQr(""); }}>{revealed ? "Скрыть ключ" : "Показать ключ"}</Button><Button variant="outline" disabled={disabled} onClick={() => void act(async () => {
        const url = URL.createObjectURL(new Blob([rootFile(master)], { type: "application/json" })), link = document.createElement("a"); link.href = url; link.download = "questlog-root.json"; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 5000); setMessage("Копия ключа подготовлена. Завершите сохранение вне браузера; файл не зашифрован.");
      })}>Скачать копию ключа</Button><Button variant="ghost" disabled={disabled} onClick={() => void act(async () => { await navigator.clipboard.writeText(master); setMessage("Ключ скопирован. Буфер обмена содержит секрет; очистите его после переноса."); })}>Копировать ключ</Button><Button variant="ghost" disabled={disabled} onClick={() => void act(async () => { if (qr) { setQr(""); return; } const module = await import("qrcode"); setQr(await module.toDataURL(ROOT_PREFIX + master, { errorCorrectionLevel: "M", width: 240, margin: 4 })); })}>{qr ? "Скрыть QR ключа" : "Показать QR ключа"}</Button></div>
      {revealed ? <label className="block text-xs">Корневой ключ<input readOnly value={master} autoComplete="off" spellCheck={false} className="mt-2 h-11 w-full rounded-sm border bg-background px-2 font-mono text-xs" /></label> : null}
      {qr ? <div className="space-y-2"><img src={qr} width={240} height={240} className="max-w-full" alt="QR корневого ключа. Дает полный доступ; показывайте только доверенному устройству." /><p className="text-xs text-muted-foreground">Сканируйте системным приложением и вставьте текст в поле импорта QuestLog на другом устройстве. Это не ссылка и не перенос задач. Можно использовать файл или вставку без QR.</p></div> : null}
      {draft ? <><label className="flex min-h-11 items-center gap-3 text-xs"><Checkbox checked={confirmed} disabled={disabled} onCheckedChange={(value) => setConfirmed(value === true)} />Я сохранил копию ключа вне браузера и понимаю риск потери</label><div className="flex flex-wrap gap-2"><Button disabled={disabled || !confirmed} onClick={() => void act(async () => { await saveRoot(localWorkspaceId, draft); setDraft(null); setInput(""); setRevealed(false); setQr(""); setConfirmed(false); setMessage("Ключ сохранен на устройстве. Проверка доступа — отдельное действие; синхронизация не включена."); })}>Сохранить ключ на устройстве</Button><Button variant="ghost" disabled={disabled} onClick={() => { setDraft(null); setInput(""); setQr(""); setRevealed(false); setError(""); }}>Отменить подготовку ключа</Button></div></> : null}
      {record && !draft ? <Button variant="outline" disabled={disabled || !permitsAuthOrigin(location.origin)} onClick={() => void act(async () => { cancel.current = new AbortController(); setChecking(true); await bootstrapRoot(record.master, cancel.current.signal); setMessage("Доступ к серверу подтвержден. Этим запросом отправлен только производный ключ авторизации, не задачи. Управление синхронизацией — ниже."); })}>Проверить доступ к серверу</Button> : null}
    </div> : null}
    {checking ? <Button variant="outline" onClick={() => cancel.current?.abort()}>Отменить проверку доступа</Button> : null}
    {message ? <p role="status" className="text-xs">{message}</p> : null}{error ? <p role="alert" className="text-xs text-red-300">{error}</p> : null}
  </section>;
}
