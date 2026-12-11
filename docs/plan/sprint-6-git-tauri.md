# Sprint 6: Встроенный Git-клиент, неизменность BYOK, упаковка Tauri 2 и Beta-hardening

Целевая архитектура: `docs/adr/ADR-0001-vault-as-source-of-truth.md`, `CLAUDE.md` §12.
Статус: **6.1.01–6.3.02 реализованы (2026-12-11; 6.3.01/6.3.02 — каркасы, сборки бандлов/apk заблокированы окружением); 6.3.03–6.4.02 не начаты**. BYOK-контракты заморожены и не изменены в 6.2.01.

## Обоснование выбора Git-библиотек

- **isomorphic-git** — web/dev/тесты (Vitest, Playwright): чистый JS, без нативных бинарников, детерминированные тесты в памяти. Ограничения честны: нет SSH-транспорта, CORS Git-хостингов в браузере, высокое потребление JS-кучи на pack-файлах >50–100 МБ.
- **libgit2 (git2) на Rust** — нативные сборки Tauri 2 (Desktop .deb/.rpm/.AppImage/.exe + Android .apk): индексация и сеть в потоке Rust, ~10 МБ памяти, без WebView-фризов и CORS, HTTPS PAT/OAuth + ed25519 SSH через системное хранилище секретов (Keyring / Android Keystore), vendored-libgit2 + rustls.

## Эпик 6.1. Встроенный Git-клиент и разрешение конфликтов

### 6.1.01 Контракт GitClient, адаптеры IsomorphicGitClient и TauriGit2Client, хранение Git-секретов вне vault
- Модули: `frontend/src/lib/git/client.ts`, `frontend/src/lib/git/isomorphic-adapter.ts`, `frontend/src/lib/git/tauri-adapter.ts`, `packaging/tauri/src/git_bridge.rs`.
- Методы: `init, clone, getRepoState, status, diff, listBranches, checkoutBranch, commit, pull, push`.
- Учётные данные — только через callback авторизации из keychain/device-local таблицы; никогда в `.git/config` как `https://token@github.com/...`.
- `init/clone` гарантируют `.questlog/staging/` и `.questlog/tmp/` в `.gitignore`; перед каждым commit — `scanStagedForSecrets` → `GIT_SECRET_DETECTED` (sk-, ghp_, github_pat_, приватные PEM).
- Проверки: Vitest с bare-репозиторием в MemoryVaultFs + Rust cargo test: init→commit→clone→edit→pull→push, ветки, отказ коммита с API-ключом, отсутствие токена в .git/config и логах.

### 6.1.02 Панель Source Control в UI и детерминированный разбор конфликтов
- Модули: `frontend/src/components/git-panel.tsx`, `frontend/src/components/git-conflict-dialog.tsx`, `frontend/src/lib/git/reconciler.ts`.
- Индикатор в sidebar: ветка, счётчик изменённых файлов, ↑ahead/↓behind, кнопки Commit/Pull/Push/Sync, построчный diff; никаких автоматических сетевых вызовов без явного включения.
- Конфликты .md: семантическое слияние непересекающихся групп полей (taskPatchGroups) между base/ours/theirs; конфликт одной группы → бейдж «Конфликт Git», диалог (Оставить мою / Принять удалённую / Собрать вручную); маркеры `<<<<<<<` не ломают чтение.
- Конфликты `.questlog/ledger/*.jsonl`: union по id, дедупликация completions по subject_key и ledger по award_key (побеждает ранняя по (created_at,id), повтор → дубликат без второй выплаты), положительная пересчётка habit_streak_adjustment, неотрицательность баланса (овердрафт конкурентной покупки → `status:"rejected"` и удаление отрицательной дельты), затем атомарная пересборка character.md.
- Проверки: два независимых клона; одновременное закрытие задачи → ровно одна выплата; одновременная покупка на последние 50 G → первая подтверждена, вторая INSUFFICIENT_FUNDS без отрицательного баланса; конфликт описания решается в Playwright без потери чек-листов.

## Эпик 6.2. Неизменность контракта BYOK поверх Vault

### 6.2.01 Подключение read-only контекста и acceptAiDrafts к Vault
- Модули: `frontend/src/lib/ai/context.ts` (источник чтения snapshot; сигнатура прежняя), `frontend/src/lib/application/accept-ai-drafts.ts`.
- Замороженные контракты (НЕ меняются): `questlog::ai-settings` v1; plaintext-ключ только на устройстве (не в .questlog/.md/.jsonl/.git/localStorage/CacheStorage/архивах); consent (consent_version=1, сброс при смене provider/base_url); строгий CSP connect-src (6 origin + loopback Ollama + Custom opt-in); 6 пресетов + custom; OpenAI Chat Completions + Anthropic Messages (дangerous-direct-browser-access) + prompt_json fallback; диагностика Ollama/CORS/CSP; `questlog::ai-drafts` v1 (retention ≤50); Accept через `acceptance_id` — теперь создаёт .md через одну VaultTransaction parents→children без начисления XP/Gold.
- Проверки: все существующие `ai-*.spec.ts` проходят без ослабления; после Accept в vault появляются валидные .md; поиск `api_key` по дереву vault и .git — 0 совпадений.

## Эпик 6.3. Упаковка Tauri 2 (Desktop + Android) и матрица релизов CI

### 6.3.01 Каркас packaging/tauri для Desktop (.deb, .rpm, .AppImage, .exe)
- Модули: `packaging/tauri/Cargo.toml`, `tauri.conf.json`, `capabilities/default.json`, `src/lib.rs`, `package.json`.
- Минимальные capabilities (доступ только к выбранной директории vault и приватной папке; запрет произвольного shell exec); геометрия окна 1280×820 (min 360×560), фон `#09090B` без белой вспышки; CSP повторяет production allowlist.
- Проверки: `cargo check / clippy -D warnings / test`; сборка .deb/.rpm/.AppImage/.exe без предупреждений безопасности.

### 6.3.02 Tauri Mobile Android (.apk) с SAF-плагином
- minSdk 26, targetSdk 35; только INTERNET (явный Git/BYOK) + SAF без MANAGE_EXTERNAL_STORAGE; обработка «Назад» и сохранение черновиков при фоне (visibilitychange/lifecycle pause).
- Проверки: сборка arm64 .apk, размер, smoke: установка → задача в vault → локальный Git-коммит на эмуляторе.

### 6.3.03 GitHub Actions матрица сборки 5 артефактов (.github/workflows/release.yml)
- Все actions закреплены по 40-символьному commit SHA; минимальные permissions; предварительный verify (typecheck, lint, Vitest, Playwright, Go legacy, npm audit); матрица build-linux/build-windows/build-android; smoke (`dpkg-deb -I`, `rpm -qip`, PE header, `unzip -t`), загрузка артефактов, `SHA256SUMS.txt`, GitHub Release на тегах v*.

## Эпик 6.4. Деприкейт Go-сервера и root-key auth, документация и Beta-hardening

### 6.4.01 Вынос Go sync-сервера и root-key auth в optional legacy профиль
- По умолчанию — Vault Mode («Создать новый Vault» / «Открыть папку Vault» / «Клонировать из Git» / «Перенести данные из прежней версии браузера»); индикатор /api/healthz скрыт, 0 фоновых запросов на :8080; auth/* sync/* backend/* — за `VITE_ENABLE_LEGACY_HTTP_SYNC=true`.
- Проверки: в DevTools Network 0 запросов при старте/навигации/CRUD; CI job backend-legacy сохраняет `go -C backend test -race ./...`.

### 6.4.02 Сквозной Beta-hardening
- Стресс 5 000 .md + 10 000 строк ledger.jsonl; обрыв питания/записи на .tmp; кириллица/пробелы/длинные пути (NTFS/ext4); отсутствие утечек BYOK/Git PAT в логах/отчётах/коммитах; axe 0 в новых диалогах, 44px touch.
- Проверки: 336+ новых Vitest, 42+ Playwright, Go legacy suite, npm audit 0, установочный smoke всех 5 пакетов.

---
Итоговая граница этого плана: **ни один атом 5.x/6.x не реализован**; зафиксированы только архитектура и контракты. Реализация — отдельными атомами по правилам CLAUDE.md (§1–§6).
