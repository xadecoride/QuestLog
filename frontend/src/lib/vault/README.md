# Vault filesystem layer

Статус: **атомы 5.1.01–5.4.01 реализованы** (Sprint 5 закрыт). Приложение остаётся
на Dexie (переключение — после Git 6.1/упаковки 6.3); мастер миграции
Dexie/backup → Vault доступен из «Данные и офлайн».

Модули:

- `fs.ts` — контракт `VaultFs`, строгая нормализация путей, нормализация
  текста (BOM/CRLF), SHA-256 для реестра подавления эха и `MemoryVaultFs`.
- `manifest.ts` — схема `.questlog/vault.json`, `initializeVault`, `openVault`,
  `readVaultManifest`, `writeVaultManifest`, `ensureVaultGitignore`.
- `fs-browser.ts` — `BrowserFsaVaultFs` (5.1.02): File System Access API,
  handle в Dexie `questlog::vault-handles`, `createWritable`, `navigator.locks`.
- `fs-tauri.ts` — `TauriNativeVaultFs` (5.1.02): тонкий клиент команд `vault_*`.
- `packaging/tauri/src/vault_fs.rs` — Rust-ядро моста (5.1.02): containment,
  атомарная запись; Tauri-команды за фичей `tauri` до crate 6.3.01.
- `fs-android-saf.ts` — `AndroidSafVaultFs` (5.1.03): двухконтурное SAF-зеркало.
- `packaging/tauri/gen/android/.../SafBridgePlugin.kt` — Kotlin SAF-плагин (5.1.03, не компилируется до 6.3.02).
- `watcher.ts` — `VaultWatcher` (debounce 150 мс) и `EchoSuppressionRegistry` (5.1.04).
- `indexer.ts` — `VaultIndexer`/`VaultReadSnapshot` (5.1.04); парсер инжектируется до 5.2.01.
- `schema.ts` — `vaultFrontmatterSchema` (дискриминированное объединение по `type`), порядок ключей (5.2.01).
- `frontmatter.ts` — детерминированный codec YAML+Markdown, round-trip, extra-поля, конфликт-маркеры, зеркало тегов (5.2.01).
- `slug.ts` — имена файлов `<slug>--<id8>.md`, stats по ключу, character path (5.2.01).
- `repository.ts` — `VaultRepository`/`VaultTransaction`, журнал намерений, recovery, команды сущностей (5.2.02).
- `migrate.ts` — одноразовый экспортер Dexie/backup → Vault с верификацией экономики (5.3.01); UI — `vault-migration-dialog.tsx`.
- `economy-store.ts` — файловый RPG-движок: staging, `commitEconomyBatch`, проекция character/stats, `VaultEconomyView` (5.4.01).
- `__tests__/fs-memory.test.ts`, `__tests__/fs-browser.test.ts`,
  `__tests__/fs-tauri.test.ts`, `__tests__/fs-android-saf.test.ts`,
  `__tests__/indexer-watcher.test.ts`, `__tests__/schema-roundtrip.test.ts`,
  `__tests__/repository-commands.test.ts`, `__tests__/migrate.test.ts`,
  `__tests__/economy-store.test.ts` — контрактные тесты слоя.

## Раскладка vault

```text
<vault-root>/
├── .gitignore                     # .questlog/staging/ и .questlog/tmp/
├── .questlog/vault.json           # манифест формата
├── tasks/ projects/ sections/ tags/ habits/ rewards/ stats/
└── .questlog/{ledger,staging,trash,tmp}/
```

Пути в API — относительные POSIX-пути от корня vault. `normalizeVaultPath`
отклоняет пустые пути, длину > 512, управляющие символы, ведущий `/`, буквы
дисков (`C:`), обратные слэши, сегменты `.`/`..` и пустые сегменты (`a//b`,
`tasks/`). Отклонение — `VaultError("VAULT_INVALID_PATH")`, а не «тихое
исправление»: путь с `..` не должен доходить до реальной ФС.

## Контракт `VaultFs`

`exists`, `stat`, `readText`, `writeTextAtomic`, `appendJsonlLine`,
`deleteFile`, `listFiles`, `watch`, `withLock`.

Семантика, общая для всех адаптеров:

- `writeTextAtomic(path, content, { expectedMtimeMs? })` заменяет файл целиком.
  Адаптеры пишут через временный файл и атомарный `rename`/`createWritable`.
  Если передан `expectedMtimeMs` и фактический `mtimeMs` изменился, запись
  отклоняется с `STALE_EDIT`, прежний файл остаётся нетронутым.
- `readText` возвращает текст без UTF-8 BOM и с `LF`; `writeTextAtomic`
  нормализует `CRLF`/`CR` в `LF` до записи.
- `appendJsonlLine(path, value)` дописывает одну строку канонического
  `JSON.stringify(value) + "\n"`, добавляя разделитель перед ней, если файл
  не заканчивался переводом строки. Это низкоуровневый примитив; дедупликация
  `subject_key`/`award_key` появится в 5.4.
- `listFiles(prefix, { recursive })` возвращает файлы (не каталоги),
  отсортированные по пути; `""` — корень vault.
- `watch(listener)` — уведомления `upsert`/`remove`. Подавление собственных
  записей по `(path, sha256)` и debounce 150 мс — ответственность
  индексатора 5.1.04, а не адаптера.
- `withLock(name, run)` — эксклюзивная блокировка. Повторный захват →
  `VaultError("SYNC_BUSY")`; блокировка освобождается в `finally`.
- `readText` отсутствующего файла → `DomainError("NOT_FOUND")`; `stat` → `null`.

## Манифест

```json
{
  "vault_format": 1,
  "vault_id": "0193a4f2-7c41-7b20-9a10-4f21c088e101",
  "authority_mode": "local_git",
  "formula_version": "rpg-v1",
  "confirmed_head_oid": null,
  "created_at": "2026-12-07T00:00:00.000Z",
  "updated_at": "2026-12-07T00:00:00.000Z"
}
```

- `vault_id` — UUIDv7; `workspace_id` домена вычисляется как `local:<vault_id>`
  (маппинг появится в 5.2), поэтому он не дублируется в каждом `.md`.
- `authority_mode`: `local_git` — подтверждение после локального Git-коммита;
  `remote_synced` — после сверки/`push` с remote (5.4, 6.1).
- `confirmed_head_oid` — подтверждённый HEAD OID или `null`, пока такого нет.
- `formula_version` фиксируется как `rpg-v1`.
- `readVaultManifest` не «лечит» файл: неизвестный `vault_format` (например
  `2`), битый JSON или несоответствие strict-схеме → `VAULT_SCHEMA_UNSUPPORTED`.
  `initializeVault` при таком манифесте не меняет ни манифест, ни `.gitignore`.
- `initializeVault` на пустой папке создаёт манифест и `.gitignore`;
  повторный вызов возвращает тот же `vault_id` и не дублирует ignore-строки.
- `openVault` без манифеста → `VAULT_NOT_OPEN`.

## `MemoryVaultFs` и тестовые помощники

`MemoryVaultFs` реализует контракт в оперативной памяти без Dexie/ФС и
используется юнит- и Playwright-тестами (в 5.1.04 — через
`window.__QUESTLOG_TEST_VAULT__`). Дополнительно (вне `VaultFs`):

- `simulateExternalWrite(path, content)` / `simulateExternalDelete(path)` —
  внешняя правка/удаление, как из Obsidian; событие watcher эмитится.
- `injectNextWriteFailure(code?)` — следующая запись/append падает до мутации,
  прежнее содержимое остаётся нетронутым (проверка отката транзакций 5.2).
- `vaultTextHash(content)` — SHA-256 в hex для реестра эха.

## Коды ошибок

`VAULT_NOT_OPEN`, `VAULT_INVALID_PATH`, `VAULT_IO_ERROR`,
`VAULT_PERMISSION_DENIED`, `VAULT_SCHEMA_UNSUPPORTED`, `VAULT_LOCKED`,
`SYNC_BUSY`; общие `STALE_EDIT` и `NOT_FOUND` остаются `DomainError`.
`VaultError` наследует `DomainError`, поэтому существующий `errorMessage`
показывает безопасный текст без пути/детьей ФС.

## Реальные адаптеры (5.1.02)

- `BrowserFsaVaultFs`: directory handle выбирается пользователем
  (`pickVaultDirectoryHandle`, feature detection `showDirectoryPicker`) и
  сохраняется в отдельной Dexie DB `questlog::vault-handles` (только handle,
  без секретов); `restoreBrowserVaultFs` восстанавливает адаптер после
  перезапуска вкладки. Перед операциями проверяется
  `queryPermission`/`requestPermission` (режим `read`/`readwrite`); denial →
  `VAULT_PERMISSION_DENIED`. Запись — `createWritable({keepExistingData:false})`
  с `abort()` при ошибке: частичные байты не публикуются, прежний файл цел.
  `expectedMtimeMs` → `STALE_EDIT`. `withLock` — `navigator.locks`
  (`ifAvailable`) с откатом на in-process `Set`; конкурентный захват →
  `SYNC_BUSY`. `watch` — feature-detected `FileSystemObserver`, без него
  no-op (полноценный watcher/indexer — 5.1.04).
- `TauriNativeVaultFs`: команды `vault_stat`, `vault_read_text`,
  `vault_write_atomic`, `vault_append_jsonl`, `vault_delete_file`,
  `vault_list_files` с аргументами `{root, path, ...}`; invoke резолвится из
  Tauri v2 globals или инжектируется (тесты), зависимость `@tauri-apps/api`
  не требуется. Ответы валидируются runtime-проверками; строковые коды Rust
  мапятся в `VaultError`/`DomainError`, сырой текст моста наружу не попадает.
  `watch` пока no-op (native notify — 5.1.04), `withLock` — in-process.
- Rust (`packaging/tauri/src/vault_fs.rs`): лексическая валидация пути +
  `canonicalize` каждого существующего компонента префикса; симлинк наружу
  (включая висячий) → `VAULT_INVALID_PATH` до чтения/записи. Запись:
  `.questlog/tmp/<unique>.tmp` → `sync_all()` → `rename` поверх цели →
  синхронизация родителя; при ошибке temp удаляется, цель не трогается.
  Текст нормализуется (BOM срезается, CRLF/CR → LF). Команды
  `#[tauri::command]` оформлены за фичей `tauri` (полноценный app crate —
  6.3.01), std-ядро тестируется обычным `cargo test` без webkit/glib.

## Границы атома

Нет UI выбора папки, индексатора/watcher, формата `.md`, Git-клиента,
миграции и экономики. Сеть не используется, ключи AI/root в слой не попадают.
## Android SAF и зеркало (5.1.03)

- `AndroidSafVaultFs(grant, mirror, bridge)`: быстрые операции идут в локальное
  зеркало (`VaultFs` в приватном каталоге приложения/OPFS), SAF — только
  дельта. `SafTreeGrant {treeUri, displayName, persistedPermission}`;
  `acquireSafTreeGrant` берёт persistable URI permission по действию пользователя.
- Синхронизация по таблице `(relPath, safDocumentId, lastSyncedMtimeMs, sha256)`
  (`syncTable()/importSyncTable()`; durable-персистентность — Vault-репозиторий 5.2):
  `syncMirrorFromSaf()` тянет внешние правки/новые/удалённые документы и не
  затирает dirty-пути (`skippedDirty`), `flushMirrorToSaf()` пакетно пишет
  локальные изменения обратно; ошибка сохраняет dirty для повтора.
- Отзыв прав (`persistedPermission=false` или `SecurityError` моста) →
  `VAULT_PERMISSION_DENIED`, зеркало не удаляется. `MANAGE_EXTERNAL_STORAGE`
  не требуется. Kotlin `SafBridgePlugin.kt` (DocumentsContract) подключается
  к Gradle в 6.3.02 и здесь не компилируется (нет Android SDK).

## Индексатор и watcher (5.1.04)

- `VaultWatcher`: подписка на `VaultFs.watch`, trailing debounce 150 мс с
  coalescing по пути (пачка git checkout/pull → один batch), `flushNow()` для focus.
- `EchoSuppressionRegistry`: кольцо `(path, sha256)` TTL 2 с, одноразовое
  подавление, tombstone для собственных удалений; `VaultIndexer.writeText`
  регистрирует эхо ДО записи и применяет результат локально.
- `VaultIndexer`: snapshot `{documents, byEntityId, fingerprints, diagnostics,
  revision}` со стабильной ссылкой; `initialize()`/`rescan()` (focus-fallback
  по mtime, неизменные не перечитываются); rename по `entityId` атомарно;
  битый документ → `vaultDiagnostics.corruptedFiles`, остальные не падают.
  Парсер — `VaultDocumentParser` (дефолт raw до настоящего в 5.2.01).
- Хук `useVaultSnapshot` в `db/use-workspace.ts` (аддитивный; приложение пока
  читает Dexie до переключения в 5.2.02).

## Формат `.md` (5.2.01)

- Файл: `---\n<YAML>\n---\n<body>`; тело — описание дословно (без синтетического H1).
- Схема: дискриминированное объединение по `type`, `ql_schema: 1`; `workspace_id`/`sync_version` в файл не пишутся.
- Сериализация детерминирована: известные ключи в фиксированном порядке типа, затем `extra_frontmatter` (ключи Obsidian, ASCII-сортировка).
- Отказы: `ql_schema !== 1`, битый YAML, неизвестный type, `due_date+due_at`, recurring+scheduled, битый rrule → `VAULT_INVALID_FRONTMATTER`; маркеры `<<<<<<<`/`=======`/`>>>>>>>` → `VAULT_CONFLICT_MARKERS`.
- `entityToVaultDocument`/`vaultDocumentToEntity(ctx)` для всех типов; `reconcileTagMirror` для двустороннего `tag_ids`/`tags`; slug ≤64 code points, stats — `stats/<key>.md`, character — `.questlog/character.md`.

## Репозиторий и транзакции (5.2.02)

- `VaultRepository.open(fs, {deviceId})`: манифест → `recoverInterruptedTransaction` → индексатор с кодеком 5.2.01.
- `VaultTransaction`: prepare (валидация + protectParent + журнал `.questlog/staging/tx-journal.json`) → apply по журналу; ошибка apply → откат по `previous_body`; crash после prepare → recovery докатывает идемпотентно при открытии.
- Команды: generic create/update/delete/restore для 7 типов + `moveTask` с потомками (фабрика `createVaultCommands` в `application/commands.ts`); правила ARCHIVED/HAS_REFERENCES/depth≤3/циклы/FK, delete→trash, restore; update не переименовывает файл.
- Приложение пока на Dexie: переключение — после миграции (5.3) и экономики (5.4).

## Миграция (5.3.01)

- `migrateDexieWorkspaceToVault(db, target)` (read-only) и `migrateJsonBackupToVault(raw, target)` (форматы 1..6 через `validateBackup`).
- Приёмник только пустой (кроме `.DS_Store`) или тот же `vault_id`; иначе `VAULT_TARGET_NOT_EMPTY`.
- Confirmed economy → `.questlog/ledger/*.jsonl`, pending → `.questlog/staging/*.jsonl`, tombstones → trash; authoritative дедуплицирует локальные копии.
- Верификация до записи: totals XP/Gold, per-stat XP, `validateEconomy`, пересчёт серий; отчёт `VaultMigrationReport`. BYOK/root/очереди не копируются.

## Файловый RPG-движок (5.4.01)

- Staging (`.questlog/staging/`, gitignored): `pending-commands.jsonl` + `estimates.jsonl`/`occurrence-estimates.jsonl`; статус в `.md` пишет репозиторий, награда до коммита — только оценка.
- `commitEconomyBatch(head)` валидирует всю очередь против подтверждённого ledger (unique subject/award, confirmed gold/щиты по порядку), дописывает `.questlog/ledger/*.jsonl` (идемпотентно по ключам), пересобирает `character.md`/`stats/*.md`, чистит staging; `local_git` подтверждает по OID, `remote_synced` без push — committed-unpushed (pending, недоступно для трат).
- `verifyProjection`: расхождение производных файлов пересобирается из ledger; битый ledger → `VAULT_ECONOMY_MISMATCH`.
- `VaultEconomyView`: confirmed по frontier ≤ `confirmedThroughSyncVersion` отдельно от pending (staging + unpushed).

Следующий атом — 6.1.01: интерфейс `GitClient` и адаптеры (isomorphic-git / Rust git2).
