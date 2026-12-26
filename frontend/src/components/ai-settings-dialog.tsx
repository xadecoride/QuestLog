import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Eye, EyeOff } from "lucide-react";
import {
  AI_PROVIDERS, clearAiKey, defaultAiSettings, draftOf, normalizeBaseUrl, providerDefaults, readAiSettings, saveAiSettings,
  type AiProvider, type AiSettings,
} from "@/lib/ai/settings";
import { testAiConnection, type AiConnectionResult } from "@/lib/ai/connection";
import { aiConnectivityAdvice, aiConnectivityHints } from "@/lib/ai/ollama";
import { aiConsentGranted, probeStructuredOutput, type AiProbeResult } from "@/lib/ai/adapter";
import { buildAiContext } from "@/lib/ai/prompt";
import { AI_MODEL_SUGGESTIONS } from "@/lib/ai/providers";
import { DomainError } from "@/lib/domain/errors";
import type { EntityMap } from "@/lib/domain/contracts";
import { errorMessage } from "@/lib/ui-errors";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { EditorDialog } from "./ui/editor-dialog";
import { InputField, SelectField, TextField } from "./ui/field";

type Props = {
  onClose: () => void; onRestoreFocus: () => void; storageIssue?: ReactNode;
  projects: EntityMap["project"][]; sections: EntityMap["section"][]; tags: EntityMap["tag"][]; contextLoaded: boolean;
};

const providerOptions = AI_PROVIDERS.map(({ value, label }) => ({ value, label }));

export function AiSettingsDialog({ onClose, onRestoreFocus, storageIssue, projects, sections, tags, contextLoaded }: Props) {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [provider, setProvider] = useState<AiProvider>("openai"), [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState(""), [storedKey, setStoredKey] = useState<string | null>(null);
  const [keyInput, setKeyInput] = useState(""), [keyCleared, setKeyCleared] = useState(false);
  const [showKey, setShowKey] = useState(false), [instructions, setInstructions] = useState("");
  const [temperature, setTemperature] = useState("0.2"), [maxTokens, setMaxTokens] = useState("2048");
  const [consent, setConsent] = useState(false), [busy, setBusy] = useState(false);
  const [error, setError] = useState(""), [status, setStatus] = useState("");
  const [checking, setChecking] = useState(false), [models, setModels] = useState<string[]>([]);
  const [check, setCheck] = useState<AiConnectionResult | null>(null);
  const [probing, setProbing] = useState(false), [probe, setProbe] = useState<AiProbeResult | null>(null);
  const checkAbort = useRef<AbortController | null>(null);
  const probeAbort = useRef<AbortController | null>(null);
  const ollamaAdvice = aiConnectivityAdvice({ provider, base_url: baseUrl });
  const ollamaHints = ollamaAdvice ? aiConnectivityHints(ollamaAdvice) : [];
  const contextReport = useMemo(() => {
    if (!contextLoaded) return { counts: null, error: "" };
    try {
      const context = buildAiContext({
        now: new Date(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: navigator.language, projects, sections, tags,
      });
      return { counts: { projects: context.projects.length, sections: context.sections.length, tags: context.tags.length }, error: "" };
    } catch (failure) {
      return { counts: null, error: errorMessage(failure) };
    }
  }, [contextLoaded, projects, sections, tags]);

  useEffect(() => () => { checkAbort.current?.abort(); probeAbort.current?.abort(); }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await readAiSettings();
        if (cancelled) return;
        const value = loaded ?? defaultAiSettings();
        setSettings(loaded); setProvider(value.provider); setBaseUrl(value.base_url); setModel(value.model);
        setStoredKey(value.api_key); setInstructions(value.custom_instructions);
        setTemperature(String(value.temperature)); setMaxTokens(String(value.max_output_tokens));
        setConsent(value.consent_version === 1);
      } catch (failure) {
        if (!cancelled) setError(errorMessage(failure));
      }
    })();
    return () => { cancelled = true; };
  }, []);

  function resetCheck(keepModels = false) {
    setCheck(null);
    setProbe(null);
    if (!keepModels) setModels([]);
  }

  const baseline = draftOf(settings ?? defaultAiSettings());
  const keyDirty = keyInput.trim().length > 0 || keyCleared;
  const dirty = provider !== baseline.provider || baseUrl !== baseline.base_url || model !== baseline.model ||
    instructions !== baseline.custom_instructions || temperature !== String(baseline.temperature) ||
    maxTokens !== String(baseline.max_output_tokens) || consent !== baseline.consent || keyDirty;

  function changeProvider(next: AiProvider) {
    const preset = providerDefaults(next);
    setProvider(next);
    // A custom endpoint has no preset: start from empty fields the user fills in.
    setBaseUrl(next === "custom" ? "" : preset.base_url);
    setModel(next === "custom" ? "" : preset.model);
    setConsent(false); setStatus(""); setError(""); resetCheck();
  }

  const destinationChanged = provider !== baseline.provider || displayBasePath(baseUrl) !== displayBasePath(baseline.base_url);
  const customIncomplete = provider === "custom" && (!baseUrl.trim() || !model.trim());

  function displayBasePath(value: string): string {
    try { return normalizeBaseUrl(value); } catch { return ""; }
  }

  async function save() {
    setBusy(true); setError(""); setStatus("");
    try {
      const requestedConsent = consent;
      const saved = await saveAiSettings({
        provider, base_url: baseUrl, model, api_key: keyInput.trim() ? keyInput : keyCleared || destinationChanged ? null : storedKey,
        custom_instructions: instructions, temperature: temperature.trim() === "" ? Number.NaN : Number(temperature), max_output_tokens: Number(maxTokens), consent: requestedConsent,
      });
      setSettings(saved); setStoredKey(saved.api_key); setKeyInput(""); setKeyCleared(false); setShowKey(false);
      setBaseUrl(saved.base_url); setModel(saved.model); setConsent(saved.consent_version === 1); resetCheck();
      setStatus(requestedConsent && saved.consent_version === 0
        ? "Провайдер или адрес изменились: согласие сброшено. Подтвердите отправку текста для нового адреса."
        : "Настройки сохранены на этом устройстве.");
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }

  async function clearKey() {
    setBusy(true); setError(""); setStatus("");
    try {
      const cleared = await clearAiKey();
      setSettings(cleared); setStoredKey(null); setKeyInput(""); setKeyCleared(false); setShowKey(false); resetCheck();
      // Clearing the key must not silently claim consent for an edited, unsaved destination.
      let sameDestination = false;
      if (cleared && cleared.provider === provider) {
        try { sameDestination = normalizeBaseUrl(baseUrl) === cleared.base_url; } catch { sameDestination = false; }
      }
      if (cleared && sameDestination) setConsent(cleared.consent_version === 1);
      setStatus(cleared ? "Ключ удален с этого устройства. Остальные настройки сохранены." : "Ключ уже не задан.");
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }

  async function checkConnection() {
    if (!settings || dirty || checking) return;
    const controller = new AbortController();
    checkAbort.current = controller;
    setChecking(true); setError(""); setStatus("");
    try {
      const result = await testAiConnection({ settings, signal: controller.signal });
      setModels(result.models); setCheck(result);
      const catalogNote = result.catalog_size > result.models.length
        ? `моделей в каталоге: ${result.catalog_size}, показано: ${result.models.length}.`
        : `моделей в списке: ${result.models.length}.`;
      setStatus(result.model_available
        ? `Подключение подтверждено за ${result.latency_ms} мс; ${catalogNote}`
        : `Подключение подтверждено за ${result.latency_ms} мс; ${catalogNote} Модель «${result.model}» не найдена в каталоге — проверьте имя или выберите из списка.`);
    } catch (failure) {
      if (failure instanceof DomainError && failure.code === "AI_CANCELLED") setStatus("Проверка подключения отменена.");
      else if (provider === "custom" && failure instanceof DomainError && ["AI_PROVIDER_ERROR", "AI_INVALID_RESPONSE"].includes(failure.code)) {
        setError("Каталог /models недоступен. Введите ID модели вручную и нажмите «Проверить модель».");
      }
      else setError(errorMessage(failure));
    } finally {
      if (checkAbort.current === controller) checkAbort.current = null;
      setChecking(false);
    }
  }

  async function runProbe() {
    if (!settings || dirty || probing || !aiConsentGranted(settings)) return;
    const controller = new AbortController();
    probeAbort.current = controller;
    setProbing(true); setError(""); setStatus("");
    try {
      const result = await probeStructuredOutput({ settings, signal: controller.signal });
      setProbe(result);
      setStatus(`Structured output подтвержден за ${result.latency_ms} мс; режим ${result.mode}; JSON валиден.`);
    } catch (failure) {
      if (failure instanceof DomainError && failure.code === "AI_CANCELLED") setStatus("Проверка structured output отменена.");
      else setError(errorMessage(failure));
    } finally {
      if (probeAbort.current === controller) probeAbort.current = null;
      setProbing(false);
    }
  }

  return <EditorDialog title="AI и ключи" description="Ключ хранится только на этом устройстве и не синхронизируется. Сохранение не отправляет данные; проверка подключения запрашивает только список моделей." dirty={dirty} busy={busy} onClose={onClose} onRestoreFocus={onRestoreFocus} storageIssue={storageIssue}>
    {!settings && !error ? <p role="status" className="text-xs text-muted-foreground">Чтение настроек AI…</p> : null}
    <div className="space-y-3">
      <SelectField label="Провайдер" value={provider} onChange={(value) => changeProvider(value as AiProvider)} disabled={busy} options={providerOptions} />
      <div className="grid grid-cols-2 gap-3 max-[420px]:grid-cols-1">
        <InputField label="Базовый URL" value={baseUrl} placeholder={provider === "custom" ? "https://ваш-endpoint.example/v1" : undefined} onChange={(event) => { setBaseUrl(event.target.value); setConsent(false); setError(""); resetCheck(); }} maxLength={2048} spellCheck={false} autoComplete="off" disabled={busy} />
        <InputField label="Модель" list="ai-model-options" value={model} onChange={(event) => { setModel(event.target.value); resetCheck(true); setStatus(""); setError(""); }} maxLength={200} spellCheck={false} autoComplete="off" disabled={busy} />
      </div>
      {provider === "custom" ? <div role="note" aria-label="Custom endpoint" className="space-y-1 border border-hairline p-2 text-[11px] text-muted-foreground">
        <p>Custom endpoint должен быть совместим с OpenAI Chat Completions: запрос идёт на <code className="font-mono text-foreground">{displayBasePath(baseUrl) || "{base}"}/chat/completions</code> (форму <code className="font-mono text-foreground">/v1/chat/completions</code>), ключ передаётся в заголовке <code className="font-mono text-foreground">Authorization: Bearer</code>.</p>
        <p>Введите ID модели вручную. Список моделей необязателен. После сохранения нажмите «Проверить модель». В приложении запрос идёт прямо с устройства; в браузере провайдер должен разрешать CORS.</p>
      </div> : null}
      <datalist id="ai-model-options">{AI_MODEL_SUGGESTIONS[provider].map((id) => <option key={id} value={id} />)}</datalist>
      {models.length ? <SelectField label={`Модели провайдера (${models.length}${check && check.catalog_size > models.length ? ` из ${check.catalog_size}` : ""})`} value={model} onChange={(value) => { setModel(value); resetCheck(true); setStatus(""); setError(""); }} disabled={busy || checking} options={(models.includes(model) ? models : [model, ...models]).map((id) => ({ value: id, label: models.includes(id) ? id : `${id} (нет в полученном списке)` }))} /> : null}
      {ollamaAdvice ? <div role="note" aria-label="Подключение к Ollama" className="space-y-1 border border-hairline p-2 text-[11px] text-muted-foreground">
        <p>Ollama: <code className="font-mono text-foreground">{ollamaAdvice.endpoint}</code>. Ключ не обязателен; QuestLog не запускает, не устанавливает и не проксирует Ollama.</p>
        <p>Запустите <code className="font-mono text-foreground">ollama serve</code>.{ollamaAdvice.cross_origin ? <> Для этого origin: <code className="font-mono text-foreground">{ollamaAdvice.origin_env}</code>.</> : null}</p>
        <p>HTTPS-страница может блокировать http:// Ollama (mixed content / Private Network Access); CSP не ослабляется и обратный прокси остаётся вашим решением.</p>
        {ollamaHints.length ? <ul className="list-disc space-y-0.5 pl-4">{ollamaHints.map((hint) => <li key={hint}>{hint}</li>)}</ul> : null}
      </div> : null}
      <div className="space-y-1.5">
        <label htmlFor="ai-key" className="block text-[11px] text-muted-foreground">API-ключ</label>
        <div className="flex gap-2">
          <input id="ai-key" type={showKey ? "text" : "password"} className="h-9 min-w-0 flex-1 rounded-sm border bg-background px-2 font-mono text-[13px] outline-none focus-visible:border-primary max-sm:h-11" value={keyInput} onChange={(event) => { setKeyInput(event.target.value); setKeyCleared(false); setStatus(""); resetCheck(); }} placeholder={storedKey ? "Ключ сохранен; введите новый, чтобы заменить" : "Вставьте ключ провайдера"} maxLength={4096} autoComplete="off" spellCheck={false} disabled={busy} />
          <Button type="button" variant="outline" className="max-sm:h-11" disabled={busy || !keyInput} aria-label={showKey ? "Скрыть введенный ключ" : "Показать введенный ключ"} onClick={() => setShowKey((value) => !value)}>{showKey ? <EyeOff className="!size-3.5" /> : <Eye className="!size-3.5" />}</Button>
        </div>
        <p className="text-[11px] text-muted-foreground">{storedKey && destinationChanged ? "Для нового адреса введите ключ заново. При сохранении старый ключ будет удалён." : storedKey ? "Ключ сохранен на этом устройстве. Сохраненный ключ не отображается." : "Ключ не задан. Без ключа облачный провайдер недоступен."}</p>
      </div>
      <TextField label="Дополнительные инструкции" value={instructions} onChange={(event) => setInstructions(event.target.value)} maxLength={20_000} rows={4} spellCheck={false} disabled={busy} />
      <div role="note" aria-label="Контекст для AI-инбокса" className="space-y-1 border border-hairline p-2 text-[11px] text-muted-foreground">
        {!contextLoaded ? <p>Контекст AI-инбокса станет доступен после загрузки рабочего пространства.</p> : contextReport.counts ? <p>Контекст для AI-инбокса: проектов — {contextReport.counts.projects}, разделов — {contextReport.counts.sections}, тегов — {contextReport.counts.tags}. Журнал, баланс и ключ не отправляются.</p> : null}
        {contextReport.error ? <p role="alert" className="text-red-300">{contextReport.error}</p> : null}
      </div>
      <div className="grid grid-cols-2 gap-3 max-[420px]:grid-cols-1">
        <InputField label="Temperature (0–2)" type="number" inputMode="decimal" step="0.1" min="0" max="2" value={temperature} onChange={(event) => setTemperature(event.target.value)} disabled={busy} />
        <InputField label="Максимум токенов ответа" type="number" inputMode="numeric" step="1" min="1" max="200000" value={maxTokens} onChange={(event) => setMaxTokens(event.target.value)} disabled={busy} />
      </div>
      <div className="border-t pt-3">
        <label className="flex items-start gap-2 text-xs"><span className="pt-0.5"><Checkbox checked={consent} onCheckedChange={(checked) => setConsent(!!checked)} disabled={busy} /></span><span>Я понимаю, что введенный текст задач и минимальный контекст будут отправлены выбранному провайдеру. Ключ передаётся провайдеру для авторизации, полный журнал не отправляется.</span></label>
        <p className="mt-2 text-[11px] text-muted-foreground">Смена провайдера или базового URL сбрасывает согласие. Сохранение ключа само по себе не является согласием. Проверка подключения запрашивает только список моделей. Для проверки модели и разбора текста нужно согласие.</p>
      </div>
      <div className="space-y-1.5 border-t pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" disabled={busy || checking || !settings || dirty || (provider !== "ollama" && !storedKey)} onClick={() => void checkConnection()} className="max-sm:h-11">{provider === "custom" ? "Загрузить список моделей" : "Проверить подключение"}</Button>
          {checking ? <Button type="button" variant="outline" onClick={() => checkAbort.current?.abort()} className="max-sm:h-11">Отменить проверку</Button> : null}
          {checking ? <span role="status" className="self-center text-[11px] text-muted-foreground">Запрос списка моделей…</span> : null}
        </div>
        <p className="text-[11px] text-muted-foreground">{dirty ? "Сначала сохраните настройки: проверка использует сохраненные значения." : provider !== "ollama" && !storedKey ? "Для облачного провайдера нужен сохраненный ключ." : "Проверка не отправляет текст задач, контекст или баланс."}</p>
        {check ? <p className="text-[11px] text-muted-foreground">Заявленные возможности: JSON Schema — {check.capabilities.native_json_schema ? "да" : "нет"}, tool use — {check.capabilities.tool_use ? "да" : "нет"}, JSON mode — {check.capabilities.json_mode ? "да" : "нет"}. Это профиль, а не проверка запросом.</p> : null}
      </div>
      <div className="space-y-1.5 border-t pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" disabled={busy || probing || !settings || dirty || !aiConsentGranted(settings)} onClick={() => void runProbe()} className="max-sm:h-11">{provider === "custom" ? "Проверить модель" : "Проверить structured output"}</Button>
          {probing ? <Button type="button" variant="outline" onClick={() => probeAbort.current?.abort()} className="max-sm:h-11">Отменить запрос</Button> : null}
          {probing ? <span role="status" className="self-center text-[11px] text-muted-foreground">Отправка синтетического запроса…</span> : null}
        </div>
        <p className="text-[11px] text-muted-foreground">{settings && !aiConsentGranted(settings) ? "Нужно сохраненное согласие: проверка отправляет синтетический текст провайдеру." : "Проверка отправляет только фиксированный синтетический текст, без задач, контекста и баланса."}</p>
        {probe ? <p className="text-[11px] text-muted-foreground">Режим: {probe.mode}; JSON валиден; ответ «{probe.note}».{probe.usage?.total_tokens != null ? ` Токенов: ${probe.usage.total_tokens}.` : ""}</p> : null}
      </div>
      <div className="flex flex-wrap gap-2 border-t pt-3">
        <Button type="button" disabled={busy || checking || !dirty || customIncomplete} onClick={() => void save()} className="max-sm:h-11">Сохранить настройки</Button>
        <Button type="button" variant="outline" disabled={busy || checking || !storedKey} onClick={() => void clearKey()} className="max-sm:h-11">Очистить ключ</Button>
        {busy ? <span role="status" className="self-center text-[11px] text-muted-foreground">Сохранение…</span> : null}
      </div>
      {status ? <p role="status" className="border border-emerald-400/30 p-2 text-xs text-muted-foreground">{status}</p> : null}
      {error ? <p role="alert" className="border border-red-400/40 p-2 text-xs text-red-300">{error}</p> : null}
      <p className="text-[11px] text-muted-foreground">Ключ хранится в IndexedDB без шифрования: XSS или вредоносное расширение может его прочитать. Это не E2EE и не заменяет отдельную копию root.</p>
    </div>
  </EditorDialog>;
}
