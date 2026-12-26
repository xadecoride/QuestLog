import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { CornerDownLeft, Mic, Plus, Terminal } from "lucide-react";
import { startVoiceCapture } from "@/lib/voice-capture";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ComposerMode } from "@/lib/ui-workspace";
import type { EntityMap } from "@/lib/domain/contracts";
import { errorMessage } from "@/lib/ui-errors";
import { readAiDraft, saveAiDraftText } from "@/lib/ai/drafts";

type Props = {
  mode: ComposerMode;
  onModeChange: (mode: ComposerMode) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  aiRef: RefObject<HTMLTextAreaElement | null>;
  project: string | null;
  projects: EntityMap["project"][];
  disabled: boolean;
  onProjectChange: (project: string | null) => void;
  onAdd: (title: string, tags: string[], project: string | null) => Promise<void>;
  onParse: (text: string, signal: AbortSignal) => Promise<void>;
  sharedText?: string;
};

const AI_SAVE_DEBOUNCE_MS = 500;

type AiDraftStatus = "loading" | "empty" | "saving" | "saved" | "error";

const aiDraftLabels: Record<AiDraftStatus, string> = {
  loading: "Чтение черновика…",
  empty: "Черновик пуст",
  saving: "Черновик сохраняется на устройстве",
  saved: "Черновик сохранён на устройстве",
  error: "Черновик не сохранён",
};

export function QuickAddBar({ mode, onModeChange, inputRef, aiRef, project, projects, disabled, onProjectChange, onAdd, onParse, sharedText }: Props) {
  const [title, setTitle] = useState("");
  const [tags, setTags] = useState("");
  const [aiDraft, setAiDraft] = useState(() => sharedText?.trim() ?? "");
  const [aiStatus, setAiStatus] = useState<AiDraftStatus>(sharedText?.trim() ? "saving" : "loading");
  const [aiError, setAiError] = useState("");
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState("");
  const [error, setError] = useState("");
  const [voiceStatus, setVoiceStatus] = useState("");
  const [listening, setListening] = useState(false);
  const voiceStop = useRef<{ stop: () => void } | null>(null);
  const adding = useRef(false);
  const parseAbort = useRef<AbortController | null>(null);
  const draftText = useRef(sharedText?.trim() ?? "");
  const draftDirty = useRef(!!sharedText?.trim());
  const draftTimer = useRef<number | null>(null);
  const mounted = useRef(true);

  const flushDraft = useCallback(async () => {
    if (draftTimer.current !== null) { window.clearTimeout(draftTimer.current); draftTimer.current = null; }
    if (!draftDirty.current) return;
    draftDirty.current = false;
    const text = draftText.current;
    if (mounted.current) setAiStatus("saving");
    try {
      await saveAiDraftText(text);
      if (mounted.current) { setAiStatus(text.trim() ? "saved" : "empty"); setAiError(""); }
    } catch (failure) {
      // The text stays dirty: retry is an explicit user action, never silent.
      draftDirty.current = true;
      if (mounted.current) { setAiStatus("error"); setAiError(errorMessage(failure)); }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    readAiDraft().then((saved) => {
      if (cancelled || draftDirty.current) return;
      const text = saved?.text ?? "";
      draftText.current = text;
      setAiDraft(text);
      setAiStatus(text ? "saved" : "empty");
    }).catch((failure: unknown) => {
      if (!cancelled) { setAiStatus("error"); setAiError(errorMessage(failure)); }
    });
    if (draftDirty.current) draftTimer.current = window.setTimeout(() => { void flushDraft(); }, AI_SAVE_DEBOUNCE_MS);
    return () => { cancelled = true; mounted.current = false; };
  }, [flushDraft]);

  // Leaving the workspace cancels an in-flight parse: the provider request
  // must not outlive the UI that started it (§5.10).
  useEffect(() => () => { parseAbort.current?.abort(); void flushDraft(); }, [flushDraft]);

  function changeAiDraft(value: string) {
    draftText.current = value;
    draftDirty.current = true;
    setAiDraft(value);
    setAiStatus("saving");
    setAiError("");
    if (draftTimer.current !== null) window.clearTimeout(draftTimer.current);
    draftTimer.current = window.setTimeout(() => { void flushDraft(); }, AI_SAVE_DEBOUNCE_MS);
  }

  // Android Share Sheet / Web Share Target delivery (ADR-036): initial state
  // prefills the AI draft; never auto-submits or sends text without consent.
  useEffect(() => () => voiceStop.current?.stop(), []);

  function toggleVoice() {
    if (voiceStop.current) { voiceStop.current.stop(); voiceStop.current = null; setListening(false); setVoiceStatus(""); return; }
    const handle = startVoiceCapture({
      onText: (text) => {
        if (mode === "ai") changeAiDraft(draftText.current ? `${draftText.current.trim()} ${text}` : text);
        else setTitle((current) => (current ? `${current.trim()} ${text}` : text));
        setVoiceStatus("Текст добавлен");
      },
      onEnd: () => { voiceStop.current = null; setListening(false); setVoiceStatus(""); },
      onError: (code) => {
        voiceStop.current = null; setListening(false);
        setVoiceStatus(code === "VOICE_UNSUPPORTED" ? "Диктовка не поддерживается браузером" : code === "VOICE_DENIED" ? "Доступ к микрофону отклонён" : "Диктовка не удалась");
      },
    });
    voiceStop.current = handle;
    if (handle) { setListening(true); setVoiceStatus("Слушаю… (локальная диктовка устройства)"); }
  }

  async function add() {
    if (!title.trim() || disabled || adding.current) return;
    const tagList = [...new Set(tags.split(/[\s,]+/).map((tag) => tag.replace(/^#+/, "")).filter(Boolean))];
    adding.current = true;
    try { setError(""); await onAdd(title.trim(), tagList, project); setTitle(""); setTags(""); inputRef.current?.focus(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { adding.current = false; }
  }

  async function parse() {
    if (disabled || parsing || !aiDraft.trim()) return;
    const controller = new AbortController();
    parseAbort.current = controller;
    setParsing(true);
    setParseError("");
    try {
      // Persist the current text first: the review opens only after the run
      // succeeded, and any failure keeps the draft and its error visible here.
      await flushDraft();
      await onParse(aiDraft, controller.signal);
    } catch (failure) {
      // A deliberate cancel is not an error: the button simply returns to its
      // idle state and the draft stays exactly as typed.
      if (mounted.current && !controller.signal.aborted) setParseError(errorMessage(failure));
    }
    finally {
      if (parseAbort.current === controller) parseAbort.current = null;
      if (mounted.current) setParsing(false);
    }
  }

  function cancelParse() {
    parseAbort.current?.abort();
  }

  return (
    <Tabs.Root value={mode} onValueChange={(value) => onModeChange(value as ComposerMode)} className="shrink-0" role="group" aria-label="Быстрый ввод">
      <div className="flex h-7 items-center gap-4 max-sm:h-11">
        <Tabs.List aria-label="Режим ввода" className="flex h-full items-center gap-4" data-keyboard-scope="native">
          <Tabs.Trigger value="task" className="h-full border-b border-transparent text-[11px] text-muted-foreground data-[state=active]:border-zinc-400 data-[state=active]:text-foreground">Задача</Tabs.Trigger>
          <Tabs.Trigger value="ai" className="h-full border-b border-transparent text-[11px] text-muted-foreground data-[state=active]:border-zinc-400 data-[state=active]:text-foreground">AI-инбокс</Tabs.Trigger>
        </Tabs.List>
        {/* A tablist may only contain tabs: the draft status lives beside it, not inside. */}
        <span className="ml-auto font-mono text-[9px] text-muted-foreground" role="status" aria-live="polite">{voiceStatus || (mode === "ai" ? aiDraftLabels[aiStatus] : null)}</span>
        <Button type="button" variant="ghost" aria-label={listening ? "Остановить диктовку" : "Диктовка"} onClick={toggleVoice} className="h-7 w-7 px-0 max-sm:h-11 max-sm:w-11"><Mic className="!size-3.5" /></Button>
      </div>
      <Tabs.Content value="task" forceMount className="outline-none data-[state=inactive]:hidden">
        <form className="ql-entry flex min-h-11 flex-wrap items-center gap-1 rounded-sm border bg-sidebar px-3 focus-within:border-primary/60 max-sm:gap-y-0" onSubmit={(event) => { event.preventDefault(); void add(); }} onKeyDown={(event) => { if (event.nativeEvent.isComposing) { if (event.key === "Enter") event.preventDefault(); return; } if (event.key === "Escape" && !adding.current && event.target instanceof HTMLInputElement) { event.preventDefault(); event.stopPropagation(); setTitle(""); setTags(""); setError(""); inputRef.current?.focus(); } }}>
          <Terminal className="mx-1 size-4 shrink-0 text-primary max-sm:hidden" aria-hidden="true" />
          <input ref={inputRef} disabled={disabled} value={title} onChange={(event) => setTitle(event.target.value)} aria-label="Название новой задачи" placeholder="Название задачи…" maxLength={300} className="h-10 min-w-0 flex-1 bg-transparent px-1 text-[14px] outline-none placeholder:text-muted-foreground max-sm:h-11 max-sm:basis-[calc(100%-90px)]" />
          <Button type="submit" className="order-last h-7 px-2.5 max-sm:order-none max-sm:h-11" disabled={disabled || !title.trim()} aria-label="Добавить задачу"><Plus /><span className="hidden lg:inline">Добавить</span><CornerDownLeft className="!size-3 max-sm:hidden" /></Button>
          <div className="flex items-center border-l pl-1 max-sm:order-last max-sm:w-full max-sm:border-l-0 max-sm:border-t max-sm:pl-0">
            <Select disabled={disabled} value={project ?? "none"} onValueChange={(value) => onProjectChange(value === "none" ? null : value)}>
              <SelectTrigger aria-label="Проект новой задачи" className="w-32"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Без проекта</SelectItem>
                {projects.filter((item) => !item.archived_at && !item.deleted_at).map((item) => <SelectItem key={item.id} value={item.id}><span className="inline-flex max-w-60 items-center gap-2 truncate"><span className="size-2" style={{ backgroundColor: item.color }} />{item.title}</span></SelectItem>)}
              </SelectContent>
            </Select>
            <input disabled={disabled} value={tags} onChange={(event) => setTags(event.target.value)} aria-label="Теги новой задачи" placeholder="#теги" maxLength={2000} className="h-8 w-24 min-w-0 bg-transparent px-2 font-mono text-[10px] outline-none placeholder:text-muted-foreground focus-visible:text-foreground max-sm:h-11 max-sm:flex-1" />
          </div>
        </form>
        {error ? <p role="alert" className="py-2 text-xs text-red-300">{error}</p> : null}
      </Tabs.Content>
      <Tabs.Content value="ai" forceMount className="ql-glass rounded-sm border bg-sidebar outline-none focus-within:border-primary/60 data-[state=inactive]:hidden">
        <textarea ref={aiRef} value={aiDraft} onChange={(event) => changeAiDraft(event.target.value)} onBlur={() => { void flushDraft(); }} aria-label="AI-инбокс — черновик" aria-describedby="ai-draft-status" placeholder="Опиши задачи, планы и сроки…" rows={3} maxLength={20000} className="block min-h-20 w-full resize-y bg-transparent px-3 py-2.5 text-[13px] leading-6 outline-none placeholder:text-muted-foreground" />
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2"><span id="ai-draft-status" className="text-[11px] text-muted-foreground">Черновик хранится на этом устройстве. Разбор отправит текст выбранному провайдеру.</span><div className="flex items-center gap-2 ml-auto"><span className="font-mono text-[10px] text-muted-foreground">до 3 минут</span>{parsing ? <Button size="sm" variant="outline" onClick={cancelParse}>Отменить разбор</Button> : <Button size="sm" variant="secondary" disabled={disabled || !aiDraft.trim()} onClick={() => void parse()}>Разобрать с AI</Button>}</div></div>
        {parseError ? <p role="alert" className="border-t px-3 py-2 text-xs text-red-300">{parseError}</p> : null}
        {aiStatus === "error" && aiError ? <p role="alert" className="border-t px-3 py-2 text-xs text-red-300">{aiError}<Button size="sm" variant="outline" className="ml-2" onClick={() => { draftDirty.current = true; void flushDraft(); }}>Повторить сохранение</Button></p> : null}
      </Tabs.Content>
      <span className="sr-only"><Kbd>N</Kbd> — новая задача, Enter — добавить.</span>
    </Tabs.Root>
  );
}
