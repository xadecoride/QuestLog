# Changelog

Все заметные архитектурные и продуктовые изменения проекта фиксируются в этом файле. Подробный журнал решений ведётся в `CLAUDE.md` (§10).

## [Unreleased] 0.2.3+audit.2026-12-18

### Fixed
- Артефакты релиза v0.2.3: APK пересобирается раздельно для arm64-v8a и x86_64 (раньше x86_64 перезаписывал общий `universal` APK), подписывается (`zipalign` + `apksigner`, secrets или явно помеченный `-test-signed` fallback) и проверяется нативной библиотекой ABI; `MainActivity` использует публичный `onWebViewCreate` вместо несуществующего `webView`; Windows-бинарник получает GUI-subsystem (`windows_subsystem = "windows"`); исправлены description/publisher/category и дублирующиеся Linux-depends (свежие `.deb`/`.rpm` собраны и проверены локально); `smoke-packages.sh` проверяет AR-члены deb и ABI-библиотеки APK.
- Vault-слой: атомарная запись `schedule-revisions.jsonl` в той же транзакции, `PendingCommand`-конверты в миграторе, проверки дублей/отрицательного gold/дат привычек/лимитов покупок/повторного redeem, корректные UUIDv7 и `calculation_revision` в reconciler (коммиты `d59b3bc`, `df40297`).
- UI/UX: 44px touch-цели на мобильных, шапка без перелива при 150% зуме, перенос текста кнопки характеристик, safe-area (`viewport-fit=cover`, `.vault-safe-area`), подключён `installVaultLifecycle`; Vault picker уведомляет Git-панель и передаёт `rootPath` в Tauri git2; `git_clone` передаёт `reference`; диалог конфликта читает ours/theirs из маркеров (коммит `d314c66` + текущая партия).
- Android/CI: `SafBridgePlugin.kt` приведён к Tauri Plugin API, добавлен Rust-плагин `saf_bridge`, релизный workflow сохраняет Kotlin-файлы поверх `tauri android init`.

### Changed
- **UI → Vault:** при активном Vault (создание/открытие/восстановление валидного handle) задачи, привычки, магазин, характеристики и AI-Accept читают и пишут `.md`/`.questlog` файлы через `VaultWorkspaceSession`/`VaultUiCommands`; Git-коммит валидирует staging и подтверждает ledger. Без активного Vault остаётся Dexie-fallback; DataDialog/onboarding показывают текущий режим. `GitPanel` подтверждает экономику до коммита (hook после secret scan) и обновляет `confirmed_head_oid`.
- README/MIGRATION/CLAUDE.md §11–§12 обновлены фактической границей Vault Mode и результатами проверки артефактов; журнал аудита и ограничений среды — `AUDIT_REPORT.md`.

### Known limitations (не выдаётся за реализованное)
- Реальный перезапуск браузера/Tauri с сохранённым FSA/Tauri handle, Tauri `git2` с https/ssh-фичами, Android SAF/apk (SDK/эмулятор), свежие Windows EXE и локальная сборка AppImage (sysroot `linuxdeploy`), Docker/ACME, реальные устройства, quota/power loss, p95 и remote CI не проверены в этой среде; main JS вырос до 724.86 kB / 220.28 kB gzip.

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
