# Vault filesystem layer

Статус: **атом 5.1.01 реализован**. Браузерный File System Access адаптер
(5.1.02), Android SAF (5.1.03), индексатор/watcher (5.1.04), формат `.md`
(5.2), миграция (5.3) и файловая экономика (5.4) ещё не реализованы.

Модули:

- `fs.ts` — контракт `VaultFs`, строгая нормализация путей, нормализация
  текста (BOM/CRLF), SHA-256 для реестра подавления эха и `MemoryVaultFs`.
- `manifest.ts` — схема `.questlog/vault.json`, `initializeVault`, `openVault`,
  `readVaultManifest`, `writeVaultManifest`, `ensureVaultGitignore`.
- `__tests__/fs-memory.test.ts` — контрактные тесты слоя.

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

## Границы атома

Слой не читает и не пишет реальный диск, не содержит Git-клиента, Dexie,
AI-ключей и экономики. Сеть не используется. Следующий атом — 5.1.02:
`BrowserFsaVaultFs`, `TauriNativeVaultFs` и Rust-мост с проверкой symlink
escape.
