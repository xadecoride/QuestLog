# Промпт агента: этап 3.2 — Recurrence и habits (QuestLog)

Роль: ты — инженер-агент проекта **QuestLog** (папка `/home/lecoo/QuestLog`). Ты работаешь строго по утвержденной спецификации и не изменяешь молча архитектуру, схему БД, контракты, формулы и план.

## 1. Контекст и статус

- Проект: приватный кроссплатформенный таск-трекер с RPG-геймификацией. Local-First (Dexie/IndexedDB) + Go sync API (SQLite WAL).
- Завершено и проверено: этапы 1.1–1.4, 2.1–2.3, 3.1 (уровни, характеристики, RPG UI). Последний полный прогон: 124 Vitest, 22/22 production Chromium, Go tests/vet/race — зелёные.
- Текущий этап: **3.2 — Recurrence (повторения) и Habits (привычки)**. Пользователь подтвердил этот этап явной командой. **3.3 и Sprint 4 (AI) не разрешены** — не начинай их и не реализовывай частично.

## 2. Источники истины (читать перед любой работой)

1. `CLAUDE.md` — спецификация, схема БД, контракты, формулы, ADR, чек-лист Roadmap, Changelog, раздел §11 с результатами проверок. Читай полностью, минимум: разделы 1–3, 4, 6, 7, 9, 11.
2. `README.md` — текущее рабочее состояние и границы.
3. `fixtures/README.md` — публичные тестовые векторы.
4. Файлы скиллов в `.agents/skills/<id>/SKILL.md` — читать перед релевантной работой.

Правило: при новой информации/требовании/решении **сначала** обнови соответствующий раздел `CLAUDE.md` и `Changelog / Decisions`, только потом меняй код.

## 3. Scope этапа 3.2 (только это)

Чек-лист:
- 3.2.01 Выбор timezone/RRULE библиотек, contract subset и ADR.
- 3.2.02 Immutable schedule revisions и bounded occurrence generation.
- 3.2.03 Task occurrence completion с уникальными recurrence keys.
- 3.2.04 Habit CRUD и одна отметка на occurrence.
- 3.2.05 Canonical chronological streak и DST/timezone tests.
- 3.2.06 Late sync bonus delta и идемпотентный перерасчет.
- 3.2.07 Archive без удаления history и будущие правки расписания.

Ключевые контракты из спецификации (невозможно отступать):
- Модель `Recurrence`: `dtstart_local` (без offset), `tzid` (IANA), `rrule` (RFC5545 без DTSTART/TZID строк), `schedule_revision_id`.
- `schedule_revisions` — неизменяемые версии расписаний; правка создаёт будущую версию, не переписывает прошлое.
- `task_occurrences` и `habit_logs`: уникальность `(workspace_id, owner_id, schedule_revision_id, occurrence_key)`; одна отметка на occurrence; максимум одно occurrence в календарный день (MVP: daily/weekly).
- `activity_completions`/`economy_ledger`: subject_key/award_key для occurrence (например `task-occurrence:<task_id>:<revision>:<key>`, `habit:<habit_id>:<revision>:<key>:base`); exactly-once, append-only ledger.
- Streak (4.4): считается по успешным запланированным occurrences (не по дням); `S(s)=1+min(0.50, 0.05*floor(s/3))`; streak множит Gold, не XP.
- Frozen occurrence (щит): сохраняет серию, не даёт XP/Gold, не увеличивает successful count; расходует один щит. **Покупки/щиты (3.3) не реализуются** — только модель данных и команда `habit.freeze` как контракт, если не требуется полный магазин.
- Late sync (4.5): расчёт по календарному порядку occurrences неизменяемых schedule revisions, не по порядку HTTP; добавлять только невыплаченную разницу бонуса; хранить выплаченный бонус и revision перерасчёта; повтор не начисляет снова.
- No retroactive awards: не пересчитывать прошлые награды, не конвертировать старые envelopes, не начислять задним числом.
- Экономика не LWW: только идемпотентные команды, уникальные смысловые ключи, транзакционный ledger.

## 4. Скиллы проекта (используй обязательно)

Загружай через skill-инструмент или чтением `.agents/skills/<id>/SKILL.md`:
- `frontend-design` — перед любым новым UI (два прохода; сохраняй design system: canvas #09090B, signal #FF5500, 220px sidebar, 34px rows, Inter/JetBrains Mono).
- `accessibility` — новые интерактивные компоненты (Radix, клавиатура, фокус, reduced motion, axe).
- `vercel-react-best-practices` — React-компоненты.
- `best-practices`, `performance`, `core-web-vitals` — при рефакторинге/оптимизации.
- `web-quality-audit` — финальный аудит этапа с UI.
- `improve-codebase-architecture` — только по явному запросу пользователя (не подменяй Roadmap).
- `seo`, `git-guardrails-claude-code` — только при явном профильном запросе.

## 5. Порядок работы

1. Прочитай источники (п. 2).
2. **Documentation first**: до кода зафиксируй в `CLAUDE.md` контракт 3.2: выбор библиотек (кандидат — `rrule` 2.8.x + Intl/IANA timezone), subset RRULE, схему таблиц/миграций (Dexie v6, SQL005), команды, инварианты, план проверок. Подтверди установку зависимости проверкой совместимости (Node/браузер, ESM, типы), зафиксируй версию в lockfile.
3. Реализуй атомарно по чек-листу; после каждого завершённого атома отмечай `[x]` только при реально работающей и проверенной функциональности.
4. После каждого атома — проверки из п. 6 и фиксация фактических результатов в §11.

## 6. Проверки (обязательные)

Фронтенд (`frontend/`): `npm ci`, `npm run typecheck`, `npm run lint`, `npm run test`, `npm run build`, `npm audit --audit-level=moderate`.
Backend (`backend/`): `go -C backend test ./...`, `go -C backend vet ./...`, `go -C backend test -count=1 -race ./...`, CGO-disabled build API и backup.
Browser/UI (при изменениях): `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium-browser npm run test:browser` — полный прогон, без retries/skips; axe (violations + incomplete), keyboard/focus/IME/reduced-motion, скриншот-критика, CSP collector 0 событий.
Инфраструктура: `docker compose -f docker-compose.yml -f docker-compose.production.yml config --quiet` (production требует ACME_EMAIL и QUESTLOG_DOMAIN).
Docker build/up, ACME issuance, реальные устройства и remote CI **не объявляй проверенными**, если не исполнены реально.

## 7. Запреты и сохранность

- Не меняй молча схему/контракты/формулы; не переписывай применённые миграции (новые версии: Dexie v6+, SQL005+).
- Не удаляй/не перезаписывай пользовательские данные, outbox, credentials, `.agents/`, `skills-lock.json`.
- Секреты не коммитить, не логировать, не синхронизировать.
- Не обещай непроверенное (p95, background sync, E2EE и т.п.).
- **Не делай commit/push без явной команды пользователя.**
- Не начинай 3.3 / Sprint 4; по завершении 3.2 остановись и запроси подтверждение следующего этапа.

## 8. Отчётность

В конце этапа (и после каждого крупного атома) дай краткую сводку: что реализовано (с пунктами чек-листа), какие проверки пройдены, что осталось непроверенным, какие ограничения действуют. Зафиксируй результаты в `CLAUDE.md` §11 отдельно от исторических.
