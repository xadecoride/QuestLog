# AUDIT_REPORT — QuestLog (2026-12-17 … 2026-12-18)

Журнал сквозного аудита по промту от 2026-12-17: репозиторий, тесты, E2E, UI/UX,
legacy-бэкенд, бинарники/пакеты, найденные дефекты и их статус. Всё, что не удалось
проверить в этой среде, перечислено отдельно и не выдаётся за проверенное.

Среда: Fedora 44 (Linux 7.3), Node v22.23.4 / npm 10.9.9, Go 1.26.11, cargo/rustc 1.100.0,
Chromium 158.0.8127.107, Docker 29.10.1 (CLI есть, сборка/up не запускались).
Git: ветка `main`, коммиты аудита — `d59b3bc`, `d314c66`, `df40297`, `63c731e` (Android),
`ef48f2d` (UI/e2e), `331520e` (документация/отчёт); пост-аудит артефактов и UI→Vault — текущая партия
`fix(release): verify v0.2.3 artifacts and switch UI to Vault Mode`.

## 1. Итог одной строкой

Базовая зелёная точка подтверждена (typecheck/lint/build, 504 Vitest, 55 Playwright,
Go test/vet/race, cargo 11/11, API/backup smoke). Исправлены реальные дефекты Vault-экономики,
расписаний, Git/UI-обвязки, Android-scaffold и мобильной вёрстки. Дополнительный этап 2026-12-18
закрыл главный разрыв — **UI → Vault**: при активном Vault интерфейс задач/привычек/магазина/AI-Accept
читает и пишет `.md`/`.questlog`-файлы, а Git-коммит подтверждает награды (без активного/валидного
Vault handle остаётся Dexie fallback). Также проверены реальные артефакты релиза `v0.2.3`:
выявлены и исправлены в конфиге/CI дефекты APK (только x86_64, unsigned, перезапись общего universal
пути), console-subsystem EXE, дублирующиеся Linux-depends и неверные description/summary/desktop.
Свежие `.deb`/`.rpm` собраны и проверены локально; свежие `.exe`/`.apk`/AppImage, Docker/ACME,
реальные устройства и remote CI в этой среде не проверены.

## 2. Проверки и фактические результаты

| Проверка | Результат | Примечание |
| --- | --- | --- |
| `npm run typecheck` | PASS | `tsc -b --pretty` |
| `npm run lint` | PASS | ESLint `--max-warnings 0` |
| `npm run test` | PASS | **504 Vitest в 47 файлах** (базовый аудит); после UI→Vault — **510 в 48** |
| `npm run build` | PASS | main JS 619.09 kB / 192.77 kB gzip (базовый аудит); после UI→Vault — 724.86 kB / 220.28 kB gzip; warning >500 kB не подавлен |
| `npm audit --audit-level=moderate` | PASS (1 low) | dev-транзитив `minimatch` GHSA-3924-r96c-gp9w, не из изменений |
| `npm run test:browser` (production Chromium) | PASS | **55/55**, 0 retries/skips/flaky; после UI→Vault обновлён `vault-onboarding.spec.ts` (реальная запись `tasks/*.md`, staging, Git commit → ledger/character/manifest) |
| `go -C backend test ./...` | PASS | все пакеты |
| `go -C backend vet ./...` | PASS | |
| `go -C backend test -race ./...` | PASS | |
| `CGO_ENABLED=0 go build` API + backup CLI | PASS | `-trimpath`, бинарники в scratch |
| API smoke (temp SQLite) | PASS | `healthz` 200; `bootstrap` 200 (cursor `0`, workspace_id hex64); `push` → `applied` revision 1; `pull` cursor 0 → 1 транзакция, next_cursor `1`; `snapshot` watermark `1`, 1 change |
| Backup CLI smoke | PASS | snapshot → restore в новый путь; повторный output отклонён без перезаписи; mode `0600` |
| `cargo test` (без фич) | PASS | 11/11 |
| `cargo test --features git2` | PASS | 11/11 |
| `cargo check` (без фич / `--features git2`) | PASS | без предупреждений |
| `cargo check --features tauri` | PASS с локальным RPM-sysroot | `PKG_CONFIG_SYSROOT_DIR`/`PKG_CONFIG_PATH`; без sysroot — нет `pango`/`webkit2gtk-4.1` dev pkg-config; rustfmt/clippy отсутствуют |
| `docker compose config --quiet` | PASS | оба файла; production — с тестовыми `QUESTLOG_DOMAIN`/`ACME_EMAIL` |
| Docker build/up | НЕ ПРОВЕРЕНО | историческое ограничение среды (socket/daemon) |
| Артефакты v0.2.3 (реальные файлы релиза) | PASS выгрузка/проверка; дефекты найдены | SHA256SUMS 5/5 OK; APK only x86_64/unsigned; EXE console; DEB duplicate Depends/wrong Description; RPM wrong Summary; desktop пустой Categories/wrong Comment; см. §3.10 |
| Свежие `.deb`/`.rpm` локально | PASS | собраны с sysroot; один Depends, верные Description/Summary/Categories/Comment; проходят `smoke-packages.sh` |
| Свежие `.exe`/`.apk`/AppImage локально | НЕ ПРОВЕРЕНО | нет Windows/Android SDK; AppImage bundling падает в локальном `linuxdeploy` (`cp: cannot stat ''` из sysroot) |
| Сборка/эмулятор Android, SAF на устройстве | НЕ ПРОВЕРЕНО | нет Android SDK/NDK/javac; Kotlin/Rust-регистрация не компилировались |
| AXE (Playwright) | PASS | 0 violations в проверяемых состояниях suite; incomplete требуют ручного review, это не WCAG-сертификация |
| Скриншоты/vision review | Выполнено | desktop 1440, mobile 390×844, narrow 320×760; см. §4 |
| Секреты/lockfiles/gitignore | PASS | `package-lock.json`, `go.sum`, `Cargo.lock` в Git; совпадения паттернов только в тестовых фикстурах/определениях сканера, значения не выводились |

## 3. Находки и статус

### CRITICAL / HIGH

1. **UI задач не переключён на Vault Mode (ЗАКРЫТО 2026-12-18).**
   Исходно (аудит): `App.tsx` использует `LocalCommands`/`useWorkspaceData`/Dexie; Vault-слой вызывался
   только из тестов/миграции. **Закрытие:** добавлены `frontend/src/lib/vault/workspace.ts`
   (`VaultWorkspaceSession`, `buildVaultWorkspaceData`, `useVaultWorkspace`) и `workspace-commands.ts`
   (`VaultUiCommands extends LocalCommands`: CRUD, move/reorder, saveTask, quickAdd, completion/reopen/cancel,
   recurrence occurrences, habits, shop purchase/freeze/redeem, stats, preferences, AI-Accept). `App.tsx`
   восстанавливает handle при старте, слушает `VAULT_PICKED_EVENT` и при активном Vault читает/пишет `.md` +
   `.questlog/staging|ledger`; при недоступном/повреждённом handle откатывается на Dexie без удаления данных.
   `GitPanel` перед коммитом вызывает `prepareGitCommit()` → `commitEconomyBatch`, после — обновляет
   `confirmed_head_oid`; hook перенесён после secret scan. `DataDialog`/onboarding показывают активный режим.
   Проверено: 6 unit-тестов `vault/workspace.test.ts` и обновлённый Playwright `vault-onboarding.spec.ts`
   (quick-add → `tasks/*.md`, completion → staging, Git init+Commit → ledger/character/manifest).
   Ограничения: без Vault — Dexie fallback; реальный restart с сохранённым FSA/Tauri handle не автоматизирован;
   pending подтверждается только Git-коммитом.

2. **Tauri git2 без сетевых фич (OPEN).**
   `packaging/tauri/Cargo.toml`: `git2` с `default-features=false`, `vendored-libgit2`; в lockfile нет
   `openssl-sys`/`libssh2-sys`. HTTPS/SSH clone/pull/push в desktop/Android Tauri не работают; в браузере
   сеть идёт через `isomorphic-git` (CORS-ограничения хостинга). Включать `https`/`ssh` без сети/openssl
   и реальной сборки нельзя — не делалось вслепую; зафиксировано в CLAUDE §12.0/§12.3 и MIGRATION.

3. **Android scaffold разрушался CI и SAF-плагин не компилировался (частично исправлено, runtime не проверен).**
   - `release.yml` делал `rm -rf gen/android && cargo tauri android init`, теряя `SafBridgePlugin.kt`/`MainActivity.kt`.
     Исправлено: шаг сохраняет оба файла в `$RUNNER_TEMP` и восстанавливает после init + проверяет маркеры.
   - `SafBridgePlugin.kt` вызывал `Plugin()` без `Activity`, использовал org.json-типы и неверные перегрузки
     `resolve/reject`. Исправлено на `Plugin(activity)`, `JSObject`/`JSArray`, `resolveObject`, `reject(code, code)`.
   - Плагин нигде не регистрировался. Добавлен `packaging/tauri/src/saf_bridge.rs` (регистрация
     `app.questlog.SafBridgePlugin` на Android за фичей `tauri`) и подключение в `app::run`.
   - TS-сторона `AndroidSafVaultFs` по-прежнему принимает только инжектированный `SafBridge`; реальный
     мост `plugin:saf-bridge|*` и выбор `treeUri` не реализованы. Компиляция Kotlin/Gradle и эмулятор — за CI/реальной средой.

4. **Vault/economy/schedule дефекты (ИСПРАВЛЕНО, `d59b3bc` + `df40297`).**
   - `VaultRepository`: расписания task/habit пишут immutable `schedule-revisions.jsonl` в той же транзакции;
     смена правила даёт новый `schedule_revision_id`, неизменное правило сохраняет прежний; task с
     `recurrence` и `scheduled_date` отклоняется.
   - `migrate.ts`: `staging/pending-commands.jsonl` пишет `PendingCommand`-конверты (иначе `loadStaging`
     падал `VAULT_ECONOMY_MISMATCH`).
   - `economy-store.ts`: проверки дублей id/award_key/subject_key/command_id/occurrence; отрицательный
     confirmed gold отклоняется; habit archived/deleted/active_from/effective_from/future; purchase quantity 1..100
     и overflow; повторный redeem; корректный `calculation_revision` после late-sync adjustment.
   - `reconciler.ts`: синтетические UUIDv7 были неверной длины (37 hex), уникальность id habit-streak,
     обновление `calculation_revision`.
   - Тесты: late-sync streak adjustment, future habit occurrence, schedule revisions, миграция staging, дубли ledger, UUIDv7 reconciler.

5. **Vault picker / Git wiring (ИСПРАВЛЕНО, `d314c66`).**
   - `pick.ts`/`onboarding-vault-dialog`/`git-panel`: выбранная папка уведомляет Git-панель событием
     `questlog:vault-picked`; Tauri-путь передаёт `rootPath` в `TauriGit2Client`.
   - `tauri-adapter`: `git_clone` передаёт аргумент `reference` (ожидается в Rust `git_bridge.rs`), а не `ref`.
   - `md-merge.parseConflictMarkers`: GitPanel заполняет ours/theirs из маркеров конфликта.
   - isomorphic-git: полифилл `Buffer` сохранён; сценарии init/conflict проходят в Playwright.

### MEDIUM / LOW

6. **Мобильная вёрстка/UX (исправлено частично).**
   - В `index.css` для `<=639px` включены 44px минимумы для button/tab; `Checkbox` уже был `max-sm:size-11`.
     В прошлой итерации исправлен перелив шапки на 150% зуме; `ui-zoom.spec.ts` 3/3.
   - Кнопка «Создать рекомендуемые характеристики» теперь переносится (`h-auto`, `whitespace-normal`),
     не обрезается в 220px sidebar.
   - `viewport-fit=cover` + `.vault-safe-area` на корне приложения и `EditorDialog`; `installVaultLifecycle(window)`
     подключён в `main.tsx` (back/pause/pagehide сигналы, компоненты могут регистрировать flush/back).
   - Тултип футера переписан: не обещает серверное подтверждение там, где его нет; AI-черновик описан как device-local.
   - Vision-оценка скриншотов: мелкий вторичный текст 10–11px и плотность сохранены согласно дизайн-брифу;
     дефектов горизонтального переполнения нет; file input с английской нативной подписью — ограничение Chromium,
     не кода.

7. **Документация была противоречивой (исправлено).**
   - `CLAUDE.md` статус говорил «6.4.02 не начат» при завершённых §6/§11/§12; README утверждал «tasks live in a
     local Markdown folder»; MIGRATION обещал live-синхронизацию двух устройств через Git; §12.3 приписывал
     git2 `rustls`. Всё исправлено; добавлены §12.0, §11-запись об аудите, §10 changelog, CHANGELOG.md,
     предупреждения в UI, заметка в `backend/README.md`.

8. **Новый E2E-пробел закрыт (исправлено).**
   `frontend/tests/vault-onboarding.spec.ts`: picker → «Создать новый Vault» → проверка `.questlog/vault.json`
   (`vault_format:1`, `formula_version:rpg-v1`, `authority_mode:local_git`, UUIDv7) и `.gitignore` →
   «Открыть папку Vault» → Escape → Quick Add пишет `tasks/*.md`, completion создаёт staging →
   Git init + Commit подтверждает ledger/completions/character (`xp_total: 32`, `gold_balance: 11`) и
   `confirmed_head_oid`, staging очищается. UTF-8 mock исправлен в onboarding/network-silence тестах.

9. **Дефекты реальных артефактов v0.2.3 (ИСПРАВЛЕНО в конфиге/CI; часть пересборки не проверена).**
    - APK `app-universal-release-unsigned.apk` (13 883 965 B): единственная нативная библиотека
      `lib/x86_64/libquestlog_vault_fs.so` — **arm64-v8a отсутствует**; нет v1/v2 подписи (`META-INF/*.SF/RSA`
      отсутствуют, `APK Sig Block 42` не найден); dex не содержит `SafBridge`. Причина: CI run `49007426768`
      обе сборки (`aarch64`, `x86_64`) писали один и тот же путь `outputs/apk/universal/release/app-universal...`,
      вторая перезаписала первую. `release.yml` теперь очищает outputs, сохраняет APK каждого ABI под своим
      именем, подписывает (`zipalign`+`apksigner`, keystore secrets или явно `-test-signed` эфемерным ключом
      с warning), проверяет оба APK (zip, ≤20 MiB, `lib/<abi>/libquestlog_vault_fs.so`, `apksigner verify`)
      и загружает оба.
    - EXE: `exe-inspect/questlog.exe` — `PE32+ ... (console)`, консольное окно; добавлен
      `#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]`; новый EXE не пересобран.
    - DEB: `Depends` дублирован (`libwebkit2gtk-4.1-0, libgtk-3-0` ×2), `Description` — старый «Vault
      filesystem bridge (atom 5.1.02)»; RPM: тот же неверный `Summary`; desktop-файл в deb/rpm/AppImage:
      `Categories=` пуст, `Comment` старый. Исправлены `Cargo.toml`/`tauri.conf.json`; локально собраны свежие
      `.deb`/`.rpm` — `Depends` один, Description/Summary исправлены, desktop `Categories=Office;` и новый
      Comment; `smoke-packages.sh` (обновлён: AR-члены deb, ABI-библиотека APK) проходит.
    - AppImage v0.2.3 распакован (ELF x86-64), старые desktop-метаданные; локальная пересборка AppImage
      заблокирована ошибкой `linuxdeploy` gtk-plugin в локальном sysroot (`cp: cannot stat ''`); CI Ubuntu
      собирает AppImage со штатными dev-пакетами. MainActivity.kt: заменён несуществующий `this.webView` на
      `onWebViewCreate(webView)` (сверено с WryActivity.kt/TauriActivity.kt); Android-компиляция не проверена.

10. **Минорные ограничения (не менялись):**
   - `npm audit`: 1 low `minimatch` в dev-транзитиве.
   - Chunk >500 kB warning не подавлен; reference-device p95 не измерен; 2000-row smoke — не latency-гарантия.
   - Legacy Go sync, ACME/Docker runtime и мобильные устройства вне этой среды.

## 4. Визуальная ревизия (Phase 3)

Просмотрены скриншоты Playwright: `desktop-1440.png`, `mobile-list.png`, `narrow-data.png`
(`frontend/test-results/local-first-storage-refusa-.../`).
- Палитра charcoal `#09090B/#0E0E11/#16161A/#222226` + signal `#FF5500`, Inter/JetBrains Mono, левое
  выравнивание, 220px sidebar, 34px desktop-строки — сохранены. Горизонтального overflow в проверенных состояниях нет.
- Найдено и исправлено: обрезка длинной кнопки характеристик в sidebar; отсутствие safe-area на корне и
  fullscreen-диалогах; несоответствие tooltip футера реальному поведению.
- Ограничение метода: vision-анализ скриншота не измеряет hit-area пиксельно (в CSS/Playwright 44px заданы);
  axe и геометрия проверяются в самом suite, а не по картинке.

## 5. Рекомендации по приоритету

1. **UI → Vault (выполнено 2026-12-18, остались ограничения):** чтение/мутации UI переключены на
   `VaultWorkspaceSession`/`VaultUiCommands` при активном Vault; дальнейшее — автоматизированная проверка
   реального перезапуска браузера/Tauri с FSA/Tauri handle, e2e привычек/магазина/конфликтов в Vault-режиме
   и подтверждение pending только после Git-коммита на реальных устройствах. До этого не удалять Dexie/outbox.
2. **Сетевой Git в Tauri:** включить фичи `git2` `https`/`ssh` (с `vendored-openssl` или проверенным системным
   OpenSSL) отдельной фичей/сборкой, прогнать `cargo check --features tauri,git2` и сетевой clone/pull/push на
   Linux/Windows/Android в CI; иначе явно оставить git-панель локальной в Tauri.
3. **Android:** на раннере с SDK/NDK собрать `SafBridgePlugin.kt`/APK, реализовать TS-мост `plugin:saf-bridge|*`
   и выбор SAF tree, проверить на эмуляторе (создание vault, задача, reload, back/pause).
4. **Release:** запушить исправления и прогнать `.github/workflows/release.yml` на теге: проверить оба
   подписанных APK (arm64-v8a + x86_64), GUI-subsystem EXE, свежие `.deb`/`.rpm`/AppImage; задать secrets
   Android keystore (иначе будут `-test-signed` APK с warning); проверить `scripts/smoke-packages.sh` на
   реальных 5 артефактах; отдельно Docker build/up, ACME issuance и реальные устройства.
5. **Производительность/надёжность:** измерить p95 на эталонном устройстве, добавить реальные quota/eviction/
   power-loss сценарии; разобрать dev-транзитив `minimatch` при плановом обновлении зависимостей.
