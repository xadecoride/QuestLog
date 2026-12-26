# QuestLog

> **Vault Mode (default, no background network):** no server or background network is required. The Go sync server + root-key auth remain available as the optional legacy profile — build the frontend with `VITE_ENABLE_LEGACY_HTTP_SYNC=true` to enable it (see `backend/README.md`).
>
> **Current Vault boundary (updated 2026-12-18):** the Markdown Vault layer (`frontend/src/lib/vault/*`), Dexie/backup → Vault one-time exporter, Git panel/isomorphic-git bridge, file RPG engine and AI context/Accept adapters are implemented and unit-tested. **Opening, creating or restoring a Vault now switches the task/habit/shop/AI-Accept UI to the Markdown vault (`VaultWorkspaceSession` / `VaultUiCommands`: `tasks/*.md`, `.questlog/staging`, `.questlog/ledger/*.jsonl`); a local Git commit validates and confirms staged economy.** The legacy IndexedDB workspace remains as the fallback when no valid Vault handle is active (so the browser JSON backup/sync panels still refer to that legacy base). Limitations: real browser/Tauri restart with a persisted handle is not covered by automated tests, and Git commits are required to confirm pending rewards. See `AUDIT_REPORT.md` and `CLAUDE.md` §11/§12. Migration of existing browser data: "Данные и офлайн" → "Перенести в Vault…" or see `MIGRATION.md`.

Local-first таск-трекер с RPG-геймификацией и AI-инбоксом. Утвержденная
архитектура, контракты, правила работы агентов и прогресс: **[CLAUDE.md](CLAUDE.md)**.

## Текущее состояние: 3.3 и атомы 4.1.01–4.1.09, 4.2.01–4.2.05 завершены; следующий — 4.3

Этапы **3.1 (RPG/характеристики), 3.2 (recurrence/habits) и 3.3 (магазин/щиты)** подтверждены и реализованы по `CLAUDE.md` §3.16–3.18. Sprint 4 (AI/BYOK) подтвержден целиком; атомы **4.1.01** (device-local provider settings, ключ и privacy consent), **4.1.02** (model list, connection test, declared capabilities), **4.1.03** (один OpenAI-compatible chat transport, consent gate и structured-output probe), **4.1.04** (диагностика Ollama и понятные CORS/mixed-content ошибки), **4.1.05** (Anthropic Messages API как второй browser-транспорт), **4.1.06** (prompt, custom preferences и minimal context), **4.1.07** (inbox JSON Schema и semantic validation), **4.1.08** (refusal/truncation и ровно один repair) и **4.1.09** (device-local черновик AI-инбокса и логи без key/raw text) реализованы и проверены; **4.2** (Review/Accept, атомы 4.2.01–4.2.05) также завершен: Review — in-memory проекция, Accept — одна транзакция через `createTask`/`createHabit` с revalidation против свежего контекста, `acceptance_id` защищает повтор; до Accept в списках задач ничего не появляется. Ниже описано проверенное состояние; полный прогресс — `CLAUDE.md` §11.

Расчетный фундамент и UI RPG завершены: одинаковые Go/TS уровни по confirmed XP, exact
rounding, threshold cache и browser Worker; SQL004 таблица характеристик и composite
stat FK через transactional rebuild без пересчета прошлых наград; released SQL001–003,
данные и receipts сохраняются. Stat wire/CRUD/assignment/projections, Dexie5,
format4, HUD с confirmed LVL/stat уровнями, диалог «Персонаж и RPG», stat selects
и RPG-off/feedback настройки реализованы и проверены. Метаданные характеристик,
выбор task/project/tag и stat XP в общей completion transaction проверены; локальные
оценки и первая история фиксируют выбранную характеристику; confirmed/stat totals
сверяются с ledger. Preferences device-local, вне export.
Текущие проверки: **336 Vitest** в 31 файле, typecheck/lint/build, `npm audit` 0 и Go
tests/vet проходят; production Chromium suite — **42/42** без retries/skips.
Isolated Chromium Worker проверяет MAX_SAFE_INTEGER/off-thread compute;
Docker/ACME/реальные устройства/remote CI не проверены.
Ниже описан сохраненный рабочий пользовательский срез; полный прогресс — `CLAUDE.md` §11.

Recurrence/habits 3.2: strict daily/weekly RRULE subset, immutable schedule revisions,
bounded occurrence generation, task occurrences, привычки с одной отметкой на occurrence,
chronological streak и positive-only late-sync bonus delta; SQL005/Dexie6/format5.
Магазин и щиты 3.3: rewards как EntityBase со snapshot цены/названия, серверно-подтверждаемые
покупки с `INSUFFICIENT_FUNDS`, pending/completed/rejected история, real-world redeem,
shield inventory и `habit.freeze` с атомарным расходом одного щита на истёкшую occurrence;
purchase-ledger с signed gold и rebuild-инвариантом `sum(gold_delta)=character.gold_balance`;
SQL006/Dexie7/format6. Локальная покупка остаётся `pending` до receipt и applied cursor,
confirmed gold не списывается локально.

AI/BYOK 4.1.01: отдельная несинхронизируемая Dexie DB `questlog::ai-settings` хранит
provider/base URL/model/ключ/лимиты и отдельный consent; ключ plaintext только на устройстве
(риск XSS/расширений, не E2EE), не попадает в workspace/outbox/sync/backup, localStorage или
CacheStorage. Панель «AI и ключи» доступна из sidebar, Command Palette и mobile navigation.
4.1.02 добавляет единственный сетевой шаг — явную кнопку «Проверить подключение»: GET списка
моделей (`{base}/models`, для Ollama `{base}/api/tags`) по сохранённым настройкам, ключ только
в заголовке, таймаут 10 s с отменой, тело ответа ≤4 MiB, полный разбор каталога и выбор модели
из списка (сохранённая модель закрепляется первой среди 200 видимых, UI пишет «N в каталоге,
M показано»), строка заявленных возможностей (не проверенных запросом). Текст задач, контекст и
баланс не отправляются, consent для этой проверки не требуется; production CSP `connect-src`
содержит только шесть провайдерских origin и loopback Ollama.
4.1.03 добавляет ровно один OpenAI-compatible Chat Completions транспорт (POST
`{base}/chat/completions`, Ollama `{base}/v1/chat/completions`, `stream:false`, таймаут 60 s,
тело ответа ≤1 MiB, ключ только в заголовке) и требует сохранённый consent перед отправкой.
Единственный пользовательский вызов — явная кнопка «Проверить structured output»
с фиксированным синтетическим текстом и strict-схемой `{ok,note}`: задачи и контекст
не отправляются, `response_format` выбирается по заявленным возможностям провайдера,
результат живёт только в памяти и не пишется в Dexie. Если провайдер отвергает
structured enforcement (400/404/422 с доказывающим телом) или возвращает не-JSON, транспорт
отдаёт `AI_STRUCTURED_UNSUPPORTED`/`AI_INVALID_RESPONSE`, а вызывающий делает ровно один
повтор в режиме `prompt_json`: без `response_format`, схема добавляется в system-сообщение и
ответ разбирается локально строго (допускается один Markdown-fence). Так работают, например,
OpenRouter free-модели без `response_format`; обычный 404 «model not found» остаётся
`AI_PROVIDER_ERROR`.
4.1.05 добавляет второй транспорт — Anthropic Messages API (`POST {base}/messages`):
`x-api-key` + `anthropic-version` + обязательный браузерный CORS-заголовок
`anthropic-dangerous-direct-browser-access: true`, `system` выносится в top-level,
`temperature` ограничивается 0..1, structured probe использует `tool_use`
(`input_schema`/`tool_choice`), `stop_reason`/`usage` маппятся в общую модель.
4.1.06 добавляет чистую сборку входа будущего AI-инбокса: `buildAiContext` отправляет
только `now`/`timezone`/`locale` и активные неархивные проекты, их разделы и теги
(без задач, журнала, баланса и ключа), `buildInboxPrompt` подставляет утвержденный
System Prompt `CLAUDE.md` §5.5 и выносит `INPUT_TEXT` в отдельный user-turn. Контекст
ограничен 200 проектами/500 разделами/300 тегами и 64 KiB; превышение даёт явный
`AI_CONTEXT_TOO_LARGE`, а не молчаливое усечение. Панель показывает counts и
«журнал, баланс и ключ не отправляются». Сети, inbox-схемы, parsing и drafts нет.
4.1.07 добавляет `frontend/src/lib/ai/inbox.ts`: Zod-схемы ответа `CLAUDE.md` §5.6 как
единственный источник истины и `z.toJSONSchema` (jitless entry) для `response_format`/
`tool_use`, `buildInboxRequest` (messages + schema + `schema_name`, без сети),
`validateInboxResponse` (структура → `AI_INBOX_INVALID`, затем проверка project/section/tag
refs, parent-дерева/циклов/глубины ≤3, `due_date`⊕`due_at`, recurring ⇒ `scheduled_date=null`)
и `requestInboxDrafts` (через `chatCompletion` с consent, drafts только в памяти, без
Dexie/outbox). Невалидные ID/связи отклоняются `AI_INBOX_INVALID_REFERENCE`, не «исправляются»;
UI-кнопки отправки и Review/Accept отсутствуют.
4.1.08 добавляет классификацию неполного ответа и ровно один repair: `aiFinishKind`
нормализует OpenAI `length`/`content_filter` и Anthropic `max_tokens`/`refusal` в
`stop|truncated|refusal|other`, читает `message.refusal`/`stop_reason`, отдаёт `finish_kind`
и `refusal` (≤500 символов). Refusal терминален (`AI_REFUSED`, без второго запроса),
обрезанный негодный JSON даёт `AI_TRUNCATED`, а `requestInboxDrafts` повторяет только
truncation/невалидный JSON/структуру/ссылки ровно один раз (assistant-заглушка + статический
фидбек, тот же consent/endpoint/schema/лимиты); второй сбой или refusal при repair →
`AI_REPAIR_FAILED`. Timeout/cancel/auth/rate-limit/network не повторяются; результат
(`attempts`/`repairs`/`repaired`) остаётся в памяти, отклонённый ответ не сохраняется.

Созданы монорепозиторий, Vite/React/TypeScript, Tailwind/shadcn/Radix setup,
Go/Gin API, SQLite WAL и Docker Compose. Визуальная система — **Tactical
High-Density Productivity + Minimalist RPG HUD**: угольные поверхности,
точечный оранжевый, боковая панель 248px, строки 38px, матовая панель ввода,
локальные Inter/JetBrains Mono. На Android — нижняя навигация и кнопка добавления.
Ctrl/Cmd +/− меняют предпочтительный масштаб (80–200%), Ctrl/Cmd+0 сбрасывает его.
В небольшом окне масштаб автоматически ограничивается, а боковое меню сворачивается.
Процент в шапке показывает фактический масштаб. При расширении окна предпочтение
восстанавливается. См. [проверки Android и масштабирования](docs/AUDIT_2026-12-26.md).
Индикатор API проверяет реальное подключение к SQLite.

**Задачи, проекты, разделы и теги сохраняются в IndexedDB после перезагрузки.**
В активном Vault Mode те же сущности читаются и пишутся в Markdown-файлы выбранной папки
через `VaultWorkspaceSession`/`VaultUiCommands`, а награды подтверждаются Git-коммитом;
если Vault не открыт или сохранённый handle недоступен, приложение работает с локальной
IndexedDB (legacy fallback) без удаления данных.
App читает reactive query; все изменения идут через транзакционные команды
с durable outbox. Workspace Dexie v7 сохраняет выпущенные v1–v6 и добавляет
серверную историю, ledger, персонажа, уникальные локальные оценки наград,
характеристики, расписания/привычки, rewards/purchases и device-local настройки UI.
Версия entity snapshot по-прежнему 2; старая локальная история и frozen requests не переписываются.

- Проекты: настройки, архив/возврат, разделы, дерево задач до 3 уровней.
- Редактор: title, статус, priority/difficulty, плановая дата, отдельный дедлайн,
  IANA timezone, теги и безопасный ограниченный Markdown с чек-листами.
- Представления: Инбокс, Сегодня, проекты, Журнал, план по дням, привычки, магазин и удаленные задачи.
- Reopen сохраняет историю и валюту; одна обычная задача оплачивается один раз за жизнь.
- Повторения: recurring task occurrences и habits на локальный день; будущую habit occurrence нельзя отметить заранее.
- Привычки: одна отметка на occurrence, chronological streak, поздняя синхронизация добавляет только неоплаченную разницу.
- Магазин: reward CRUD, покупка только при достаточном подтвержденном gold, pending/confirmed/rejected история,
  redeem real-world награды и заморозка истёкшего пропуска щитом.
- Удаление мягкое, restore явный; связанные сущности защищены от каскадного удаления.
- Ошибки записи и конфликт другой вкладки сохраняют введенный черновик.
- Порядок: fractional keys, dnd-kit и меню перемещения с доступной альтернативой.
- Production PWA: офлайн-перезагрузка, включая редакторы, локальные шрифты и backup Worker.
- «Данные и офлайн»: валидируемая JSON-копия, точное восстановление без overwrite,
  явный запрос защиты хранения и управление обновлением приложения.
- Большие списки: первые 200 строк и кнопка «Показать еще 200»; counts — весь набор.
- Отдельный корневой ключ: создание, импорт файла/текста/QR, внешняя копия и явная проверка доступа.
- Go: SQL001–006 с workspace-isolated FK, immutable history/ledger, command-only balance,
  bootstrap/verifier, Push/Pull/snapshot и защитой запросов.
- Синхронизация projects/sections/tasks/tags/habits/rewards: явное включение, пауза, безопасные повторы,
  атомарное применение серверных данных поверх локальных правок и статус неподтвержденных операций.
- Production TLS через Caddy и согласованный SQLite snapshot/restore в новый файл.

Новые завершения/reopen/cancel синхронизируются как идемпотентные команды, не LWW-поля.
Сервер рассчитывает rpg-v1 XP/Gold и атомарно сохраняет task/history/ledger/balance/receipt.
Завершение срабатывает сразу по Space/checkbox: без диалога подтверждения и без отдельного
шага «назначить награду». HUD, строка и объявление показывают награду в тот же момент.
Начисленная сумма — оптимистичная проекция `economyView`: confirmed ledger плюс
неразрешённые локальные оценки. HUD показывает `Опыт`/`Золото` как эту сумму, а
`Подтверждено сервером`/`Ожидает подтверждения` отдельной строкой; LVL следует
оптимистичной сумме и может понизиться, если сервер отклонит команду. Confirmed
`gold_balance = sum(ledger.gold_delta)` остаётся единственным авторитетным балансом.
Строки показывают `+{xp} XP · {gold} G`, а `✓` добавляется только после серверного
подтверждения субъекта. Без сервера награды остаются локальными оценками, не local-final
валютой; повторное закрытие после reopen второй награды не даёт.
RPG-off скрывает HUD и награды визуально, не останавливая начисления.
Покупки и щиты тоже command-only: локальная покупка `pending` до receipt и applied cursor,
confirmed gold не списывается локально, а сервер отклоняет перерасход (`INSUFFICIENT_FUNDS`).
Заморозка не даёт XP/Gold: она сохраняет streak и расходует один щит одной привычки.
Review/Accept (4.2) реализован: Review открывается только по явному действию «Разобрать с AI», живёт в памяти, а Accept создаёт задачи/привычки одной транзакцией без наград; провалидированные draft вне Review не сохраняются.
Старые completion envelopes/blocked receipts сохраняются без преобразования или автоматических
повторов. Явное повторное завершение со старой историей использует `legacy_none`: награды
задним числом нет. Новая работа — новая задача, не многократное закрытие одной.
AI-инбокс сохраняет черновик на устройстве и отправляет текст только при явном разборе с согласием; кроме шести известных провайдеров доступен **Custom (OpenAI-совместимый)**: свой base URL, модель и API-ключ (с v0.2.6 для HTTPS не нужна настройка Compose). Введите ID модели вручную, сохраните настройки с согласием и нажмите «Проверить модель»: каталог `/models` необязателен. В установленном приложении Custom работает через нативный HTTP-клиент без CORS и редиректов, ключ передаётся напрямую провайдеру. В браузере требуется CORS. Base URL можно вставить целиком (`…/v1/chat/completions`, `…/v1/models`, `…/messages`, `…/api/tags`): QuestLog срезает только эти app-endpoint суффиксы и не дублирует путь. Если браузер вообще не отправил запрос из-за CSP, показывается отдельный `AI_CSP_BLOCKED`. После сетевого `TypeError` выполняется bare `GET` с `mode:"no-cors"` на origin (без ключа, тела и текста): если хост ответил, показывается `AI_CORS_BLOCKED` — provider не отдаёт `Access-Control-Allow-Origin` и из браузера недоступен; если не ответил — `AI_NETWORK_ERROR` (сеть/VPN/недоступный хост). Провайдеры, рассчитанные только на серверные вызовы (например `code.verboo.ai`), из браузера не работают без прокси: dev-помощник `scripts/ai-cors-proxy.mjs` (`AI_PROXY_UPSTREAM=… npm run ai:proxy`, base URL `http://127.0.0.1:8787`, только для http-страницы) добавляет CORS-заголовки локально; встроенного Go-прокси нет, ключ через сервер QuestLog не проводится. 4.1.01 сохраняет
только device-local настройки/ключ/consent, 4.1.02 по явной кнопке запрашивает лишь
список моделей (без текста задач и контекста), а 4.1.03 по отдельной явной кнопке отправляет
только фиксированный синтетический structured probe. 4.1.04 добавляет локальную диагностику
Ollama: точный endpoint `{base}/api/tags`, `OLLAMA_ORIGINS=<origin страницы>` при cross-origin,
предупреждения mixed content / Private Network Access для HTTPS→HTTP и неверного `/v1` пути,
отдельный код `AI_OLLAMA_UNREACHABLE` (облако сохраняет `AI_NETWORK_ERROR`). 4.1.05 добавляет
Anthropic Messages API (`POST {base}/messages`) с browser-CORS opt-in
`anthropic-dangerous-direct-browser-access: true`, top-level `system` и tool_use для
structured probe; ключ остаётся только в заголовке `x-api-key`. 4.1.06 добавляет
минимальный контекст (только активные проекты/разделы/теги, `now`/timezone/locale)
и сборку prompt из утвержденного §5.5 с `custom_instructions`; он ничего не отправляет,
не пишет в Dexie и не создает drafts. 4.1.07 добавляет схему ответа §5.6 и semantic
validation (`frontend/src/lib/ai/inbox.ts`): `aiInboxJsonSchema` из Zod (jitless
`z.toJSONSchema`), `buildInboxRequest` без сети, `validateInboxResponse`
(`AI_INBOX_INVALID` для структуры, `AI_INBOX_INVALID_REFERENCE` для неизвестных/
несогласованных project/section/tag и невалидного parent-дерева) и `requestInboxDrafts`
через `chatCompletion` с consent, возвращающий drafts только в памяти. 4.1.08 классифицирует
неполный ответ (`finish_kind`: `stop|truncated|refusal|other`, `refusal` ≤500 символов),
делает refusal терминальным (`AI_REFUSED`), обрезанный негодный JSON — `AI_TRUNCATED`,
и повторяет только truncation/невалидный JSON/структуру/ссылки ровно один раз; второй
сбой или refusal при repair → `AI_REPAIR_FAILED`. Repair не меняет consent, endpoint,
schema, модель и лимиты, а assistant-заглушка не воспроизводит отклонённый ответ.
4.1.09 сохраняет текст AI-инбокса в отдельной несинхронизируемой Dexie DB
`questlog::ai-drafts` v1: `drafts` (единственная запись `slot="composer"`, пустой текст
удаляет её) и append-only `logs` (retention ≤50), которые создаются только по явной записи
и не входят в workspace/outbox/sync/backup/CacheStorage. Логи содержат только provider,
model, outcome, безопасный `error_code`, `finish_kind`, `attempts`, `repairs`, `latency_ms`,
`usage` и `text_length` — без ключа, base_url, prompt, INPUT_TEXT и ответа провайдера.
`persistInboxRun` пишет текст до запроса, `last_run` — метаданные, а провалидированные
drafts остаются в памяти. Textarea восстанавливает черновик после reload, сохраняет его
с debounce 500 ms и честно показывает статус; `AI_STORAGE_ERROR` не подменяется memory-fallback.
Dialogs и транспорты ничего не проксируют, не ослабляют CSP и не делают сеть без явного
действия; Review/Accept открывается только по кнопке «Разобрать с AI», живёт в памяти, а
Accept создаёт задачи/привычки одной транзакцией без наград (см. 4.2 выше).

### AI-инбокс: практические лимиты

Живые проверки на реальных ключах (2026-12-04, OpenRouter `nvidia/nemotron-3-ultra-550b-a55b:free`, `json_mode`) показали, что оба реальных промта упирались не в схему, а в лимиты вывода и форму ответа:

- **Форма ответа.** Модель обязана вернуть строгий §5.6-объект `{"schema_version":"1","tasks":[…],"habits":[…],"warnings":[…]}`. Голый массив или объект без обязательных полей отклоняется `validateInboxResponse` как `AI_INBOX_INVALID` (частая причина «пустого» результата `tasks=0, habits=0`).
- **`max_output_tokens`.** Дефолтные `2048` недостаточны и дают `AI_TRUNCATED`, после чего repair упирается в тот же cap и возвращает `AI_REPAIR_FAILED`. Ориентиры: 13 привычек стабильно проходят при **≥4096** (~47 s через `requestInboxDrafts`, ~2400 completion-токенов); DevOps-roadmap из 39 задач — при **≥12288** (~128 s, ~7200 токенов). Значение `8192` для DevOps нестабильно (обрезка на первом вызове), поэтому для длинных промтов ставьте 12288.
- **Лимит задач.** Схема принимает до `50` tasks / `50` habits / `20` warnings (`AI_INBOX_MAX_TASKS/HABITS/WARNINGS`). Старый DevOps-промт генерировал 78 задач и не мог быть принят; переписанный укладывается в 39 (1 root + 12 этапов 0–11 + 26 сгруппированных подзадач), сохраняя ссылки и ⚠️ внутри описаний.
- **Таймаут и отмена.** AI-инбокс больше не наследует общий `AI_CHAT_TIMEOUT_MS=60_000` (он остаётся для проверки подключения и probe): `requestInboxDrafts` применяет собственный per-call бюджет `AI_INBOX_TIMEOUT_MS=180_000` к каждой попытке, поэтому привычки (~47 s) и DevOps (~128 s) укладываются, а repair после долгого первого ответа тоже получает полный бюджет (худший случай 2×180 s до `AI_REPAIR_FAILED`). Пока разбор идёт, кнопка «Разобрать с AI» становится «Отменить разбор» и прерывает запрос без потери черновика; UI честно пишет «до 3 минут». Поднимать лимиты §5.7 или дробить промт на батчи по-прежнему не требуется.
- **Repair.** `AI_INVALID_RESPONSE`/`AI_STRUCTURED_UNSUPPORTED` повторяются в `prompt_json` (без `response_format`, схема в system-сообщении), а `AI_TRUNCATED`/`AI_INBOX_INVALID`/`AI_INBOX_INVALID_REFERENCE` — в объявленном режиме; refusal и transport/auth-ошибки терминальны. Второй негодный ответ → `AI_REPAIR_FAILED`, максимум два вызова провайдера.

### Локальный слой (для разработки)

- `frontend/src/lib/db/`: versioned schema и транзакционный bootstrap.
- `frontend/src/lib/domain/`: contracts, IDs, FK/tree validation и error codes.
- `frontend/src/lib/application/`: commands и очередь, без HTTP.
- `frontend/src/lib/backup/`: строгий формат, semantic validation и отдельный Worker.
- `frontend/src/lib/auth/`: Web Crypto, отдельная credentials DB и bootstrap transport.
- `frontend/src/lib/sync/`: wire contracts, frozen requests/receipts, runner и shadows/rebase.
- `frontend/src/lib/ai/`: device-local settings/key/consent, transports, prompt/inbox schema и drafts/logs.
- `frontend/src/lib/rpg/`: отдельный progression Worker/client и HUD-wiring.
- `frontend/src/lib/application/README.md`: примеры вызовов и ограничения.
- `.github/workflows/checks.yml`: frontend/backend checks, actions pinned на SHA.

Локальный bootstrap запускается при открытии UI, не создает демонстрационные сущности.
Local identity — `local:<UUIDv7>`, **не** root secret или серверный auth workspace.
Отказ IndexedDB не приводит к silent fallback или очистке данных/outbox.
IndexedDB не является резервной копией: browser eviction/XSS и приватный режим
остаются ограничениями; даже предоставленный persist не заменяет скачанную копию.

### Управление

| Действие | Клавиши |
| --- | --- |
| Command Palette | Cmd+K / Ctrl+K |
| Новая задача | N |
| Добавить через верхнее поле | Enter |
| Перейти между строками | J/K или ↑/↓ |
| Отметить / снова открыть | Space |
| Редактировать название выбранной задачи | Enter |
| Открыть детали выбранной задачи | D |
| Переместить выбранную задачу | M |
| Отменить редактирование / закрыть palette | Escape |
| Сегодня / Инбокс / Журнал | 1 / 2 / 3 |

Хоткеи не перехватывают обычный ввод текста или клавиши нативных Radix controls.
На мобильном sidebar открывается кнопкой навигации; Quick Add остается в workspace.

Нажатие на название открывает детали. В проекте кнопка настроек управляет проектом
и разделами, «Только открытые / Все задачи» переключает фильтр. Архивные проекты
доступны в sidebar, но задачи read-only: можно вернуть проект или явно переместить
задачу в Инбокс. «Теги» открывает управление тегами.

Quick Add в Сегодня ставит сегодняшнюю дату в часовом поясе устройства.
Сегодня включает запланированные на местный день задачи и просроченные дедлайны
(включая наследуемые), а не все задачи Инбокса. Журнал показывает первое завершение
и отдельно актуальное состояние задачи. Чек-лист сохраняется кнопкой редактора,
не завершает задачу и не дает самостоятельных наград.

Escape в Quick Add очищает текущие название/теги, но не перехватывает IME composition.
В Инбоксе и проекте drag меняет порядок только настоящих siblings; для перемещения
между проектами/разделами/родителями нажмите «Переместить» или M. В меню доступны
«Выше», «Ниже», начало/конец и позиция перед соседней задачей. Клавиатурный drag:
Space на handle → стрелки → Space; Escape отменяет. Журнал, удаленные и архив не
сортируются. Filtered child с невидимым родителем перемещается через явное меню.

**Данные привязаны к origin браузера:** localhost с разными портами и Compose
используют разные IndexedDB. Это не потеря данных и не автоматический перенос;
для переноса используйте явный JSON export/import. Не очищайте данные сайта ради
«повторного входа».

### Резервная копия и защита хранения

1. Откройте «Данные и офлайн» кнопкой в верхней панели или через Command Palette.
2. Нажмите «Скачать JSON-копию» и убедитесь, что файл сохранен вне браузера.
3. На нужном origin выберите файл и явно подтвердите восстановление.
4. Сохраните открытые session drafts и подтвердите перезагрузку для выбранного workspace.

Формат `questlog-local-backup` v1 поддерживает прежние local-only копии; v2 дополнительно
сохраняет sync binding, frozen requests, receipts, shadows и серверные revisions; v3 —
ledger, confirmed history/character и pending estimates (в том числе без подключения к серверу);
v4 добавляет `character_stats`, v5 — recurrence/habits/streaks/occurrence estimates, v6 —
rewards и local/authoritative purchases. Все форматы сохраняют IDs, первые завершения,
tombstones, HLC и **всю очередь во всех states**, включая `sending` и подтвержденные retained
записи; entity schema_version=2; файлы v1–v5 читаются точно при пустых новых таблицах.
Лимиты: **25 MiB UTF-8 / 50 000 records**; parse/validation/serialization — в Worker.
Файл **не зашифрован**: пользовательский текст может содержать секреты. Храните его
приватно. Корневой ключ не включается: для него нужна отдельная копия. AI/BYOK
настройки и ключ (4.1.01) живут в отдельной DB и также не входят в task backup.

Import — точное восстановление в workspace из копии, **не merge, не replay HTTP**.
Запись допустима только в пустой или полностью идентичный target. Непустые
отличающиеся данные отклоняются без overwrite. Исходное пространство не удаляется;
до reload его можно снова явно выбрать кнопкой «Вернуть исходное пространство».
Другие вкладки сохраняют drafts, но блокируют запись до явного reload. Повторный
import не дублирует entities/history/commands. Formats2/3 сохраняют прежний device ID;
это восстановление копии, не enrollment нового независимого устройства. Для второго
устройства предпочтителен новый локальный workspace + импорт того же root + opt-in sync.
После reload bound-копия может продолжить sync только с отдельно сохраненным matching root;
без него данные остаются локальными. Recovery sending выполняется только под Web Lock.

«Запросить защиту хранения» вызывает `navigator.storage.persist()` только по кнопке.
UI различает предоставление, отказ, отсутствие API и ошибку; отказ не ломает CRUD.
Storage estimate приблизительный, включает кеши. Grant не абсолютная защита и не backup.

### Доступ к серверу — отдельно от синхронизации

1. В «Данные и офлайн» создайте корневой ключ или импортируйте существующий.
2. Скачайте **«Копию ключа»** или перенесите ключ в менеджер паролей. Файл и QR
   содержат полный секрет, не ссылку; показывайте их только доверенному устройству.
3. Подтвердите, что внешняя копия сохранена, затем сохраните ключ на устройстве.
4. Нажмите **«Проверить доступ к серверу»** для явного bootstrap POST без отправки задач.
   Создание/импорт/сохранение ключа сами по себе сеть и синхронизацию не запускают.

256 случайных бит, HKDF-SHA256 выводит независимые ключи авторизации и шифрования.
Сервер получает только `K_auth`, сохраняет SHA-256 verifier и вычисляет identity.
Master/ключ шифрования никогда не отправляются; E2EE пока **не включена**.
Повтор bootstrap безопасен; отмена не гарантирует, что сервер не успел создать пустой workspace.
Нет email/password recovery и надежного отзыва одного устройства. Потеря ключа и всех копий необратима.

Импорт принимает canonical Base64URL (43 символа), hex (64) или `questlog-root-v1:<43>`.
Файл ключа — strict `questlog-root` v1 JSON, максимум 4 KiB. Камера/scanner и BIP39
не подключены: сканируйте QR системным приложением и вставляйте текст вручную.
На втором устройстве импорт того же ключа открывает доступ к той же **серверной** identity,
но сам по себе **не переносит задачи**. Локальные IDs, history, registry и outbox не
переименовываются; для получения серверных задач нужно отдельно включить sync ниже.

Ключ хранится plaintext в отдельной IndexedDB `questlog::credentials`, не в task DB,
не в CacheStorage и не в JSON-копии задач. XSS, расширения и browser eviction остаются
рисками. Разный ключ в занятом local-workspace slot возвращает ROOT_CONFLICT без overwrite;
не очищайте site data для решения конфликта. Ключ скрыт до явного раскрытия,
hide/close удаляют раскрытый текст/QR из DOM. Clipboard и скачанный файл тоже нужно защищать.
Для передачи нужен HTTPS либо Vite localhost. Vite preview не имеет API proxy.

### Включение и границы синхронизации

1. Сохраните root и внешнюю копию ключа. Для второго устройства импортируйте **тот же** root.
2. В «Данные и офлайн» → «Синхронизация» подтвердите передачу текста серверу **без E2EE**.
3. Нажмите **«Включить синхронизацию»**. Runner делает bootstrap, сначала Pull, затем Push/Pull.
4. Следите за статусом в верхней панели и счетчиками неподтвержденных/заблокированных операций.
   Пока панель данных открыта, автоматическая отправка приостановлена; используйте
   **«Синхронизировать сейчас»** или закройте панель.

После opt-in sync работает при запуске, восстановлении сети, возвращении в приложение
и по foreground timer (15s). Web Locks не позволяют двум вкладкам одновременно отправлять
очередь; без Web Locks безопасного fallback нет и UI сообщает об ограничении.
**«Поставить синхронизацию на паузу»** не удаляет binding/данные/очередь и не блокирует
локальный CRUD. Отмена может произойти после server commit: повтор использует прежний
сохраненный запрос, не создает новый mutation ID или повторный эффект.

Реплицируются проекты, разделы, задачи и теги, включая tombstones. Серверная identity
отображается в локальный alias только на границе transport: DB name, local workspace ID
и IDs сущностей не меняются. Конкурентные поля используют causal/group LWW, placement —
атомарный subtree move. Экономические поля не LWW: unique subject/award keys защищают
от второй выплаты с другого устройства, retries и потерянного success response.

Сервер принимает **новые versioned** task.complete/reopen/cancel. Старые envelopes без
economy_version по-прежнему OPERATION_NOT_SUPPORTED и остаются в blocked-очереди.
Локальная immutable история и отдельное серверное подтверждение сохраняются обе; Журнал
объединяет их по задаче, предпочитая локальную первую запись. Заблокированная старая команда
не мешает новой правке текста/metadata. Terminal rejection
не переотправляется автоматически: исправление — новая явная команда с новым ID.
Подтвержденные outbox записи тоже сохраняются; их учитывают receipts и примененный cursor,
а не удаление очереди. Поэтому ненулевое количество записей в backup не означает pending.

При expired cursor runner получает полный snapshot+watermark и сохраняет pending/history.
Если серверные данные вместе с pending нарушают связи/дерево, Pull откатывается с
SYNC_CONFLICT, без продвижения cursor или автоматического удаления правок. Скачайте
JSON-копию перед разбором конфликта; не очищайте origin storage. LWW — не text CRDT.
Service worker не выполняет транспорт, background sync на mobile не гарантируется.
Receipt без примененной revision не означает confirmed XP/Gold. Полный snapshot не может
удалить уже известный ledger или изменить immutable запись; несовпадение сумм/связей откатывает
весь Pull без автоматического «ремонта». Rejected estimate хранится, но не входит в pending
сумму без нового явного completion. Экономические snapshots и прошлые суммы не переоцениваются
при изменении difficulty/priority/deadline. Установка новой PWA-версии и reload — явные:
старый frontend остановится на строгой валидации новых read types без удаления данных.

## Требования

- Node.js >= 22.13, npm >= 10;
- Go >= 1.26 (pure-Go SQLite, CGO не требуется);
- Docker с Compose >=2.24.4 — для production override (`!reset`).

## Разработка

В корне проекта:

```bash
npm ci
npm run dev
```

Frontend: **http://localhost:5173**.

В другом терминале, также из корня:

```bash
go -C backend run ./cmd/server
```

Backend: **http://localhost:8080/healthz**.
SQLite создается в `backend/data/questlog.db`; старт применяет SQL001/002/003 с workspaces,
entities/task_tags, devices, sync_heads/changes/receipts, field stamps и history/ledger/character. Seeds нет;
локальные entities поступают только после явного включения sync.
Version/checksum mismatch останавливает API, без удаления или repair старой DB.
Vite проксирует `/api/*` на backend и удаляет префикс `/api`.
Отсутствие API не блокирует локальный CRUD. API health не является sync-status.

Необязательные настройки:

- `frontend/.env.example` → `frontend/.env.local`: `API_PROXY_TARGET` для Vite;
- `backend/.env.example`: `HOST`, `PORT`, `SQLITE_PATH`, `ALLOW_INSECURE_LOOPBACK`, `TRUSTED_PROXY_CIDRS`;
  Go **не загружает `.env` автоматически** — передайте переменные процессу:

```bash
PORT=8090 SQLITE_PATH=data/dev.db go -C backend run ./cmd/server
```

`SQLITE_PATH` относительно рабочей папки backend; директория создается автоматически.

## Production build и офлайн

```bash
npm run build
npm run preview
```

Откройте **http://localhost:4173** онлайн и дождитесь сообщения «Оболочка сохранена
для офлайн-перезагрузки» в «Данные и офлайн». Затем reload и локальный CRUD работают
без сети, включая lazy editors/backup Worker. **В `npm run dev` service worker отключен.**
Требуется secure context (HTTPS либо localhost); первый visit без сети не работает.
Vite preview нужен для проверки сборки, не для публичного deployment.
В нем локальный CRUD и подготовка ключа работают, но проверка серверного доступа
требует реального same-origin proxy (Vite dev или TLS deployment).

Shell кеширует только build assets, HTML, self-hosted fonts/icons; не API,
внешние/non-GET запросы или задачи. Задачи остаются в IndexedDB. Backend не нужен
для локального CRUD, а service worker не делает sync/background transport.
Обновление остается waiting и отображается в панели: «Установить обновление»,
затем отдельный reload с предупреждением о потере session drafts. Auto reload нет.
Старые shell caches сохраняются для открытых вкладок/lazy chunks; автоматическая
очистка старых версий пока не реализована, размер виден через storage estimate.

## Docker Compose

Из корня:

```bash
docker compose up --build
```

- UI: **http://localhost:8081**;
- API: **http://localhost:8080/healthz**;
- API через frontend proxy: **http://localhost:8081/api/healthz**;
- SQLite: persistent volume `questlog_sqlite`;
- контейнер backend работает непривилегированным пользователем;
- healthcheck проверяет SQLite; frontend ожидает здоровый backend.

Порты доступны только на loopback. Чтобы изменить их, скопируйте root
`.env.example` в `.env` и задайте `FRONTEND_PORT` / `BACKEND_PORT`.
Это **локальная конфигурация, не production TLS deployment**.
Bootstrap через HTTP nginx→backend здесь намеренно отклоняется: peer контейнерный,
а не loopback. Используйте Vite localhost или production TLS для проверки доступа;
не подделывайте forwarded protocol и не доверяйте всей Docker-сети.
Без opt-in задачи находятся только в IndexedDB. Production TLS sync сохраняет
поддерживаемые entities в SQLite volume, но локальные pending/status/history могут
отсутствовать на сервере. Backup volume не заменяет browser JSON-копию и root copy.

Остановка без удаления данных:

```bash
docker compose stop
```

Не используйте `docker compose down -v`, если данные нужно сохранить.
Работающая WAL-БД требует согласованного backup: копирования одного `.db`
недостаточно. Используйте snapshot CLI ниже, не копируйте один .db при активном WAL.

### Production TLS/self-hosting

В root `.env` задайте реальный `QUESTLOG_DOMAIN` (DNS hostname, не URL) и `ACME_EMAIL`.
DNS должен указывать на сервер, порты 80/443 — быть доступны; проверьте отсутствие
конфликта subnet `172.30.81.0/24` с собственной сетью/VPN.

```bash
docker compose -f docker-compose.yml -f docker-compose.production.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.production.yml up --build -d
```

Caddy 2.11.9 выдает TLS и проксирует `/api/*` прямо в Go, shell — в nginx.
Backend/frontend не имеют published ports, backend доверяет protocol только
фиксированному Caddy IP `/32`; `ALLOW_INSECURE_LOOPBACK=false`.
HSTS относится только к текущему host, без includeSubDomains/preload.
CSP запрещает сторонние scripts/connect/embeds; inline styles нужны Radix/DnD,
inline scripts не разрешены. Шрифты/Worker self-hosted. Access logs выключены.
`connect-src` содержит только фиксированный allowlist шести AI-провайдеров и loopback
Ollama, без `*`; HTTPS-страница не сможет обратиться к `http://` Ollama из-за mixed
content, а CORS/BYOK на стороне браузера зависит от правил провайдера (Anthropic требует
явный `anthropic-dangerous-direct-browser-access`, который приложение отправляет). Панель
«AI и ключи» показывает точный endpoint и `OLLAMA_ORIGINS=<origin страницы>`, но ничего
не проксирует и не ослабляет CSP: HTTPS reverse proxy перед Ollama остаётся решением оператора.
Если provider вообще не отдаёт CORS-заголовки (серверный API), QuestLog показывает
`AI_CORS_BLOCKED`; работать это может только через CORS-совместимый endpoint или внешний
прокси. `scripts/ai-cors-proxy.mjs` — локальный dev-помощник на loopback, не production
и не часть Go-сервиса.
Не включайте request/header/body debug logs с ключами.

Bootstrap: пустое тело, query запрещен; header 8 KiB/body 1 KiB, DB deadline 5s,
HTTP 5/10/10/60s, client cancel/10s timeout и response limit 4 KiB. Лимиты — 30/min
на **реальный peer IP**, 300/min суммарно; X-Forwarded-For игнорируется. За Caddy
все клиенты поэтому делят лимит 30/min. Health не ограничивается этим limiter.
Sync имеет отдельный peer limiter **120/min**, global **1200/min**; XFF также игнорируется.
Каждый sync cycle делает bootstrap, поэтому действует и его лимит. Push — до 100 mutations,
1 MiB body/64 KiB mutation; Pull — до 100 целых transactions/8 MiB, snapshot — 25 MiB/50k entities.
DB deadline 5s, sync client request deadline 10s, API no-store и не кешируется service worker.
Oversized semantic subtree получает TRANSACTION_TOO_LARGE без partial writes/revision.
Один API, локальный SQLite volume, не NFS. ACME issuance/Docker runtime требуют
проверки на целевом сервере; локальные native TLS checks их не заменяют.

### SQLite snapshot и восстановление

Используйте приватный каталог назначения; output должен быть **новым** путем.
CLI создает 0600 snapshot через `VACUUM INTO`, включая committed WAL, и проверяет
integrity, FK и migration checksums. Source обязан существовать; никаких overwrite
или восстановления поверх рабочей DB.

```bash
go -C backend run ./cmd/backup -source data/questlog.db -output data/backup-2026-11-25.db
# Restore: еще один проверенный snapshot, обязательно новый путь.
go -C backend run ./cmd/backup -source data/backup-2026-11-25.db -output data/restored-2026-11-25.db
```

После успешной проверки **остановите API**, явно поменяйте `SQLITE_PATH` на restored
файл и запустите API снова. Сохраните исходную DB/WAL; не удаляйте volume/outbox.
В контейнере есть `/app/questlog-backup`:

```bash
docker compose exec backend /app/questlog-backup -source /app/data/questlog.db -output /app/data/new-snapshot.db
```

Для production добавьте те же `-f` файлы к команде Compose. Snapshot содержит
private text и auth verifiers, **не зашифрован**; шифрование, offsite/retention и
проверки восстановления — ответственность оператора. Серверный snapshot не
заменяет browser task backup или отдельную root copy, не обещает power-loss durability.
CLI проверяет **текущую SQL001/002/003 схему**, включая revisions/change log/receipts и ledger. Snapshot
старой схемы требует отдельной явной миграции через API на новом пути; CLI не
делает silent upgrade или repair. Receipt/change log пока не очищаются автоматически.

## Проверки

```bash
npm run typecheck
npm run lint
npm run build
npm run test
npm exec --workspace @questlog/frontend -- playwright install chromium
npm run test:browser
npm audit --audit-level=moderate
go -C backend test ./...
go -C backend vet ./...
go -C backend test -race ./...
docker compose config
```

Health response:

```json
{"status":"ok","service":"questlog-api","database":"ready"}
```

HTTP 503 возвращается при недоступной SQLite. В публичный ответ не попадают
внутренние ошибки или пути к БД.

Исторические итоговые проверки 2.3: clean npm ci/typecheck/lint/build и **107 Vitest tests в 15 файлах** успешны,
audit **0 vulnerabilities**; Go test/vet/race и CGO-disabled API/backup builds проходят.
Main JS **672.24 kB / 210.51 kB gzip**, Worker **117.23 kB**; warning >500 kB не подавлен.
Native Caddy/TLS подтверждает 32 XP/11 G и один ledger после reopen/recomplete,
direct HTTP 403/CSP events 0. SQL003 snapshot→new-path restore сохраняет ledger/receipts,
output 0600 и no-overwrite проверены. Обе Compose configurations валидны.

Полная production Chromium suite — **18/18 сценариев** без retries/skips: два независимых
устройства, одна lifetime-награда, lost JSON ack после commit/duplicate retry, offline
pending/reload, reopen/recomplete, legacy import без back-pay и exact format3 restore с
отдельным root. Прежние CRUD/keyboard/mobile/PWA/update/storage/movement проверки проходят.
Go/TS fixtures и migration tests проверяют rpg-v1 rounding/deadlines, nonempty Dexie v3→v4
и SQL002→003, immutable tables, atomic rollback/overflow, pending preservation и full resync.

2000-row smoke: 200→400 DOM rows, 38px desktop и 16/13/19 полностью видимых строк на
1440×900/1280×768/768×1024 (после масштабирования ADR-035); mobile/narrow без horizontal
overflow в проверенных состояниях, Android-док и glass-материал покрыты `design-android.spec.ts`.
Fixture write/reload/page expansion **2248 ms** — не command latency или reference-device p95.
Axe: **0 violations в 27 записанных состояниях**, 46 incomplete требуют ручной проверки;
отдельный update audit также проходит. Это не WCAG certification. CSP collector через
contexts/reload — **0 events**; Zod UI/health/Worker jitless, без unsafe-eval.
Screenshots economy HUD/list/mobile dialogs просмотрены; confirmed/estimate и preview различимы.

Reference-device p95 не измерен; 2000-row smoke не гарантия 20ms. Rendering ограничен, но
весь dataset читается в read-only reactive snapshot; server command validation тоже
использует bounded полный workspace, не indexed/scalable engine.
Подробные текущие результаты и исторические проверки 2.2/предыдущих этапов — CLAUDE.md §11.

Browser harness поднимает отдельный production preview на 127.0.0.1:4179; каждый auth/sync/economy
сценарий получает настоящий Go API и свою временную SQLite DB, не делит peer limiter с соседним
тестом. Несколько устройств внутри одного сценария используют один API и обычные production limits.
Go 1.26 нужен также frontend CI. Contexts изолированы от пользовательского профиля.
Report: `frontend/playwright-report/`, screenshots/attachments: `frontend/test-results/`
(Git ignored). Для установленного Chromium:
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium-browser npm run test:browser`.
Фактические результаты, screenshots и ограничения — `CLAUDE.md`, раздел 11.
**Не проверены:** Docker build/up (socket permission blocker), ACME issuance, реальные
Android/iOS/Safari/assistive technology, real quota/eviction/power loss и remote GitHub Actions.
Native TLS и Compose validation не заменяют контейнерный runtime или целевые устройства.

## Структура

```text
frontend/  — Vite + React, Radix UI, domain/Dexie, backup/PWA/auth/sync, Vitest/Playwright
backend/   — Go + Gin, SQL migrations, health/bootstrap/Push/Pull/snapshot, backup CLI
fixtures/  — публичные auth/sync/rpg-v1 Go/TS vectors, не пользовательские credentials
deployment/ — Caddyfile для TLS и same-origin proxy
.github/   — workflow frontend/backend checks
CLAUDE.md  — единый источник архитектурных решений и Roadmap
```

Этап **3.3 завершен**, Sprint 3 закрыт в проверенном объеме. **3.1/3.2** также завершены.
Атомы **4.1.01** (AI settings/ключ/consent), **4.1.02** (model list/connection test/capabilities),
**4.1.03** (OpenAI-compatible chat transport/consent gate/structured probe), **4.1.04**
(диагностика Ollama/CORS/mixed-content), **4.1.05** (Anthropic Messages API/tool_use),
**4.1.06** (prompt/custom preferences/minimal context), **4.1.07** (inbox JSON Schema/semantic validation),
**4.1.08** (refusal/truncation и ровно один repair), **4.1.09** (device-local черновик
AI-инбокса и логи без key/raw text) и **4.2** (Review/Accept, атомы 4.2.01–4.2.05)
реализованы и проверены; следующий — 4.3 (beta hardening), не начат.
Commit/push не выполнялись; данные и retained outbox сохранены.
