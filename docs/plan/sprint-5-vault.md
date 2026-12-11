# Sprint 5: Vault как источник истины, миграция и файловый RPG-движок

Целевая архитектура: `docs/adr/ADR-0001-vault-as-source-of-truth.md`, `CLAUDE.md` §12.
Статус: **5.1.01 реализован (2026-12-07), 5.1.02–5.2.02 реализованы (2026-12-11); 5.3.01–5.4.01 не начаты**. UI и команды остаются на Dexie до миграции (5.3) и экономики (5.4); репозиторий — библиотечный слой с фабрикой `createVaultCommands`.

## Эпик 5.1. Файловый слой Vault, атомарный ввод-вывод и наблюдение за ФС

### 5.1.01 Контракт VaultFs, манифест .questlog/vault.json и MemoryVaultFs для тестов
- Модули: `frontend/src/lib/vault/fs.ts`, `frontend/src/lib/vault/manifest.ts`, `frontend/src/lib/vault/README.md`, `frontend/src/lib/domain/errors.ts`.
- Манифест `.questlog/vault.json`: `vault_format: 1`, `vault_id: UUIDv7`, `authority_mode: "remote_synced" | "local_git"`, `formula_version: "rpg-v1"`, `created_at: RFC3339`.
- Структура: `tasks/ projects/ sections/ tags/ habits/ rewards/ stats/ .questlog/ledger/ .questlog/staging/`.
- Коды ошибок: `VAULT_NOT_OPEN, VAULT_IO_ERROR, VAULT_PERMISSION_DENIED, VAULT_SCHEMA_UNSUPPORTED, VAULT_LOCKED`.
- Проверки: Vitest — создание vault, валидация vault.json, отказ на `vault_format > 1` без перезаписи, эксклюзивный `withLock`, инъекция IO-ошибок в MemoryVaultFs; существующие 337 Vitest остаются зелёными.

### 5.1.02 Адаптер File System Access API (Desktop Web) и нативный Rust FS-мост (Tauri Desktop)
- Модули: `frontend/src/lib/vault/fs-browser.ts`, `frontend/src/lib/vault/fs-tauri.ts`, `packaging/tauri/src/vault_fs.rs`.
- `writeTextAtomic(relPath, utf8Content, expectedMtimeMs?)`: запись во `~questlog/tmp/<uuid>.tmp`, `sync_all()/flush()`, атомарный `rename`; защита от path traversal (отклонение `..`, абсолютных путей, симлинков наружу — `VAULT_INVALID_PATH`); нормализация LF без BOM.
- Проверки: Vitest + `cargo test` (tempfile::TempDir): обрыв записи не повреждает прежний файл; конкурентная запись со старым mtime → `STALE_EDIT`; `../` блокируется.

### 5.1.03 Мост Android SAF + локальное рабочее зеркало OPFS/AppData
- Модули: `frontend/src/lib/vault/fs-android-saf.ts`, `packaging/tauri/gen/android/plugins/saf_bridge/`.
- Постоянный `takePersistableUriPermission` на `treeUri`; двухконтурный режим: libgit2/быстрые операции — в `app_data_dir/vaults/<vault_id>`, SAF-мост синхронизирует дельту по `documentId/lastModified`; отзыв прав → `VAULT_PERMISSION_DENIED` + повторный выбор без очистки индекса.

### 5.1.04 Инкрементальный индексатор и файловый Watcher
- Модули: `frontend/src/lib/vault/watcher.ts`, `frontend/src/lib/vault/indexer.ts`, `frontend/src/lib/db/use-workspace.ts`.
- Таблица отпечатков `Map<relPath, {sha256, mtimeMs, entityId}>`; окно подавления собственных записей по `(relPath, sha256)` с debounce 150 мс; backends: notify (Tauri), ContentObserver/lifecycle resume diff (Android), FileSystemObserver + fallback-опрос при фокусе (браузер).
- Проверки: внешнее изменение .md обновляет строку <300 мс без перезагрузки; открытый несохранённый редактор не затирается, показывается баннер `STALE_EDIT`.

## Эпик 5.2. Формат .md, YAML frontmatter и маппинг доменных сущностей

### 5.2.01 Строгие Zod-схемы frontmatter и парсер/сериализатор YAML + Markdown
- Модули: `frontend/src/lib/vault/schema.ts`, `frontend/src/lib/vault/frontmatter.ts`, `frontend/src/lib/vault/slug.ts`.
- Имена файлов: `<type-dir>/<slug>--<id.slice(-8)>.md`; stats — `stats/<key>.md`; персонаж — `.questlog/character.md`; канонический ключ — `frontmatter.id` (UUIDv7).
- Маппинг EntityBase → frontmatter: `ql_schema: 1, id, type, created_at, updated_at, deleted_at, updated_by_device_id`; `workspace_id` из `.questlog/vault.json` (`local:<vault_id>`); `sync_version` = Git blob/commit ревизия (в домене "0" либо порядковый номер коммита леджера).
- Task: `status, priority, difficulty, project_id, section_id, parent_task_id, sort_key, scheduled_date, due_date XOR due_at, timezone, completed_at, stat_id, reward_mode, recurrence, tag_ids` + зеркало `tags` (человекочитаемые названия для Obsidian).
- Markdown-тело: `# <title>` опционален; далее `description_md` с чек-листами `- [ ] / - [x]`; неизвестные ключи — в `extra_frontmatter` без потерь.
- Проверки: property/round-trip для всех 7 типов; `parse(serialize(entity)) === entity`; сохранение `aliases/cssclasses`; отказ на одновременных due_date+due_at; глубина ≤3 и отсутствие циклов parent_task_id.

### 5.2.02 Переключение LocalCommands на транзакционный Vault-репозиторий
- Модули: `frontend/src/lib/application/commands.ts`, `frontend/src/lib/vault/repository.ts`, `frontend/src/lib/db/read-workspace.ts`.
- `VaultTransaction` собирает пакет изменений в памяти, валидирует инварианты (дерево, ARCHIVED, HAS_REFERENCES, protectParent reward_mode="none"), пишет `.questlog/staging/tx-journal.json` перед атомарной заменой .md; при падении — докат/откат при старте.
- Проверки: адаптация командных тестов через MemoryVaultFs; 2000 задач/пагинация 200; перемещение поддерева; защита от удаления со ссылками; откат при инжектированной ошибке записи второго файла.

## Эпик 5.3. Одноразовая миграция из IndexedDB и JSON-бэкапов в Vault

### 5.3.01 Экспортер Dexie / JSON Backup v1..v6 -> Vault
- Модули: `frontend/src/lib/vault/migrate.ts`, `frontend/src/lib/backup/format.ts`, `frontend/src/components/vault-migration-dialog.tsx`.
- Исходная IndexedDB — строго read-only, не удаляется после экспорта; экспорт только в пустую/идентичную папку (`VAULT_TARGET_NOT_EMPTY`).
- Переносятся: активные сущности, tombstones (→ `.questlog/trash/`), schedule_revisions, confirmed economy_ledger, activity_completions, inventory_purchases, habit_logs, habit_streaks, character; pending-оценки и pending-покупки — в `.questlog/staging/`.
- В конце — `validateEconomy` + поэкземплярное сравнение количества и `sum(gold_delta)` с исходником.
- Проверки: фикстуры v1..v6 и заполненной Dexie v7; повторный запуск в чужую папку отклоняется; Playwright-мастер миграции.

## Эпик 5.4. Файловый RPG-движок, append-only Ledger и двухфазное подтверждение

### 5.4.01 Append-only .questlog/ledger/*.jsonl, проекция character.md и буфер .questlog/staging/
- Модули: `frontend/src/lib/vault/economy-store.ts`, `frontend/src/lib/domain/economy.ts`, `frontend/src/lib/rpg/client.ts`.
- Авторитетные файлы: `ledger.jsonl`, `completions.jsonl`, `purchases.jsonl`, `habit-logs.jsonl`, `schedule-revisions.jsonl` (коммитятся в Git); каждая строка — канонический JSON, сортировка при компактификации по `(created_at, id)`.
- `.questlog/character.md`: человекочитаемая карточка; при чтении/коммите проверяется `gold_balance === sum(gold_delta)` и `xp_total === sum(xp_delta)`; расхождение → пересборка строго из ledger.jsonl; битая строка → `VAULT_ECONOMY_MISMATCH` без молчаливого обнуления.
- Буфер `.questlog/staging/` (gitignored): `pending-commands.jsonl`, `estimates.jsonl`, `occurrence-estimates.jsonl`.
- Правило confirmed: Space сразу пишет статус в .md + оценку в staging (HUD = confirmed+pending), но не в ledger.jsonl и без `✓`; перенос staging → ledger — только `commitEconomyBatch` внутри Git-коммита; в `remote_synced` — после сверки с remote (push/fast-forward/reconciled HEAD); в `local_git` — после локального коммита с пометкой «Подтверждено в локальном Git».
- Проверки: reopen/повторное закрытие не создаёт вторую строку; покупка на pending gold → `INSUFFICIENT_FUNDS`; habit.freeze списывает ровно 1 подтверждённый щит без XP/Gold; ручная правка gold_balance в character.md не даёт фальшивого золота.
