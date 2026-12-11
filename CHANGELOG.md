# Changelog

Все заметные архитектурные и продуктовые изменения проекта фиксируются в этом файле. Подробный журнал решений ведётся в `CLAUDE.md` (§10).

## [Unreleased] 0.2.0-vault

### Added
- Beta-hardening (6.4.02): нагрузочный профиль 5000 `.md` + 10000 строк ledger, crash-consistency атомарных записей, матрица имён файлов (кириллица/эмодзи/NTFS-safe slug ≤64), аудит отсутствия ключей/токенов в vault и `.git`, XSS-устойчивость Markdown-рендера, axe-проверки новых Vault-диалогов и 44px touch-цели, `scripts/smoke-packages.sh` для всех пяти установочных форматов.
- Архитектурное решение `docs/adr/ADR-0001-vault-as-source-of-truth.md` и раздел `CLAUDE.md` §12 о переходе на модель локального Markdown-vault и Git-синхронизации.
- Контракт и Zod v4 (`jitless`) схемы `frontend/src/lib/vault/schema.ts` для сериализации задач, проектов, разделов, тегов, привычек, характеристик, наград и append-only `.jsonl` журнала `rpg-v1` с сохранением пользовательских полей Obsidian.
- Абстракция файловой системы `frontend/src/lib/vault/fs.ts`: атомарная запись через временный файл, адаптер браузерного File System Access API, мост к Tauri 2 FS, типизированная заглушка Android SAF и `MemoryVaultFs` для Vitest/Playwright.
- Единый контракт встроенного Git-клиента `frontend/src/lib/git/client.ts` (`clone`, `pull`, `commit`, `push`, `status`, `diff`, ветки, разрешение конфликтов, `LedgerReconciler` и pre-commit защита от утечки API-ключей).
- Конфигурация Tauri 2 (`packaging/tauri/tauri.conf.json`) и релизная матрица `.github/workflows/release.yml` для сборки `.deb`, `.rpm`, `.AppImage`, `.exe` и `.apk`.
- Руководство `MIGRATION.md` по безопасному одноразовому переносу данных из IndexedDB (`questlog::<workspace_id>`) и `questlog-local-backup` (v1..v6) в папку vault.

### Changed
- Подтверждение наград `rpg-v1` переведено с обязательного Go-сервера на двухфазную фиксацию через `.questlog/staging/` (`pending`) и проверенный Git-коммит `.questlog/ledger/*.jsonl` (`confirmed`), сохраняя инвариант `sum(gold_delta) = character.gold_balance`.
- Слой BYOK (`questlog::ai-settings`, `questlog::ai-drafts`, consent, CSP `connect-src`, шесть провайдеров + Custom, диагностика Ollama/CORS) сохранён без изменений контракта.

### Deprecated
- Go/Gin + SQLite сервер синхронизации (`backend/`), клиентский HTTP sync-раннер (`frontend/src/lib/sync/*`) и `root-key` авторизация (`frontend/src/lib/auth/*`) переведены в статус необязательного self-hosted legacy профиля и убраны из основного пользовательского потока.
