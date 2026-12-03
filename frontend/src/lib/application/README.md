# Local application commands и sync bridge (1.2–2.3)

Этот слой подключен к persistent `App.tsx`. Он не делает HTTP-запросов и
не устанавливает confirmed XP/Gold. Completion сохраняет статус, локальную
immutable историю, первую immutable estimate и versioned outbox атомарно.
HTTP transport/receipts и authoritative economy реализованы отдельно в `lib/sync/`;
UI по-прежнему пишет
entities только через application commands, сеть не блокирует обычный CRUD.

## Вызов из application entry

```ts
import { bootstrapLocalWorkspace } from "../db/bootstrap";
import { LocalCommands } from "./commands";
import { LocalOutbox } from "./outbox";

const { identity, db } = await bootstrapLocalWorkspace();
const commands = new LocalCommands(db, identity.device_id);
const outbox = new LocalOutbox(db, identity.device_id);

const project = await commands.create("project", { title: "Работа" });
const tag = await commands.create("tag", { title: "Фокус" });
const task = await commands.createTask({
  title: "Проверить контракт",
  project_id: project.id,
  tag_ids: [tag.id],
  timezone: "Europe/Moscow",
});
await commands.updateTask(task.id, { title: "Проверить локальный контракт" });
await commands.moveTask(task.id, {
  project_id: null,
  section_id: null,
  parent_task_id: null,
});
const deleted = await commands.deleteTask(task.id);
await commands.restoreTask(task.id, {
  expected_deleted_at: deleted.deleted_at,
  tombstone_sync_version: deleted.sync_version,
});

await commands.completeTask(task.id); // First immutable completion + pending estimate, not confirmed balance.
await commands.reopenTask(task.id);   // History/estimate/awards remain; no second award on recomplete.
const current = await db.tasks.get(task.id);
await commands.saveTask(task.id, {
  expected: current, // Original snapshot: stale edits fail atomically with STALE_EDIT.
  patch: { description_md: "- [ ] Проверить сохранность" },
});
await commands.quickAdd({ task: { title: "Новая задача" }, tag_titles: ["Фокус"] });

const snapshot = await outbox.ready(); // Raw local snapshot, not receipt-aware pending counts.
// Use syncSummary/runSync below for synchronization, never claim/recover from each tab.
// Close when the application owner releases the workspace.
db.close();
```

`create/update/delete/restore(kind, …)` поддерживают `task/project/section/tag`.
`moveTask` принимает **полный** placement и переносит subtree атомарно.
Все entity writes + изменения parent reward_mode + outbox + HLC входят в одну
Dexie transaction. Для чтения использовать Dexie/liveQuery/useLiveQuery,
не заводить вторую копию entities в React/Zustand. UI никогда не пишет таблицы напрямую.

## Ограничения и ошибки

- Strict Zod отклоняет неизвестные поля, invalid dates/timezones и недопустимые enums.
  ID/revision, placement, status/completed_at и экономика не принимаются в task patch.
- Recurrence/stat references пока только `null`; их таблицы/правила не реализованы.
- Проверяются FK/workspace/tombstones, section/project, parent/project, cycles и
  максимум 3 уровня. Родитель с children имеет `reward_mode=none`.
- Delete — soft-delete. Связанные entities, включая ссылки из tombstones, защищены
  от удаления. Move при tombstoned descendants требует сначала явного restore.
- Архив сохраняет данные. Tasks/sections архивного проекта read-only, кроме
  явного move task в активный проект/Инбокс; metadata самого проекта редактируема.
- Status/completed_at не LWW patch: только `completeTask/reopenTask/cancelTask`.
  Cancelled task нужно reopen перед complete. First history unique на жизнь task.
  `formula_version=rpg-v1` — версия snapshot, не признак оплаченного award.
- `saveTask` объединяет patch/полный placement/status в одной transaction,
  проверяя исходный snapshot. `quickAdd` атомарно создает task и явные tags,
  dedupe titles trim/case-insensitive, без silent truncation.
- Restore проверяет известные timestamp/revision и повторно валидирует связи.
- `DomainError.code` — безопасный machine-readable код. Zod и IndexedDB errors
  передаются вызывающему коду; UI показывает безопасную ошибку и сохраняет ввод.
  Не логировать raw input, секреты или целиком database payloads.
- Default creation добавляет fractional sort_key в конец sibling group; старые UUID
  сохраняются. Порядок — ASCII `(sort_key,id)`, не localeCompare. Непредставимый
  интервал вызывает transactional destination-only rebalance, включая outbox/HLC.
- Released DB v1/v2/v3 не менять; v3 добавляет sync_control/requests/receipts,
  сохраняя entities/history/queue/shadows/cursor/HLC. Entity snapshot schema_version=2,
  v4 добавляет authoritative_completions/economy_ledger/characters/completion_estimates,
  не конвертируя legacy commands/history. Новые миграции требуют v5+. Registry/credentials v1 отдельно.
  Local registry identity и DB names не переименовываются: wire server workspace ID
  отображается в local alias на transport boundary.

## Локальные outbox helpers

`claim` атомарно переводит pending/due retry в sending и увеличивает attempts.
`retry` принимает безопасный error code + UTC next_retry_at; `block/unblock`
дают явное управление blocked state. `recoverSending` сохраняет ID/payload,
переводя interrupted sending в retry. Ни один метод не подтверждает успех,
не применяет server shadow, не очищает очередь и не продвигает pull cursor.

Recovery допустим **только при владении эксклюзивным runner**. В 2.2 `runSync`
использует Web Locks, dependency ordering, backoff/jitter и HTTP mapping; не запускайте
raw claim/recovery из каждой вкладки. Helpers сами не учитывают accepted receipts:
подтвержденные записи не удалены и могут присутствовать в raw outbox snapshot.

## Sync bridge (2.2–2.3)

```ts
import { readRoot } from "../auth/credentials";
import { bindSync, pauseSync, runSync, syncSummary } from "../sync/client";

// Root must already be saved explicitly; consent to plaintext server upload is required in UI.
const root = await readRoot(identity.workspace_id);
if (!root) throw new Error("ROOT_REQUIRED");
await bindSync(db, identity, root.workspace_id); // Persist alias binding/opt-in; no HTTP here.
const abort = new AbortController();
await runSync(db, identity, abort.signal); // Exclusive Web Lock through bootstrap/Pull/Push/Pull.
const summary = await syncSummary(db); // Receipt + applied cursor-aware pending/blocked counts.
await pauseSync(db); // Keep binding, frozen requests, entities and outbox.
```

- Root save/test не opt-in. `useSync` запускает runner только при enabled binding,
  при startup/online/foreground/manual и bounded foreground timer. DataDialog
  приостанавливает automatic scheduling; explicit manual/enable доступны.
- Web Locks — единственный эксклюзивный runner; unsupported → LOCKS_UNSUPPORTED,
  contention → SYNC_BUSY, никаких небезопасных fallback leases.
- Request frozen по original mutation ID до HTTP и не переписывается при retry.
  Exact accepted/rejected receipts сохранены отдельно; blocked_dependency retryable
  без terminal receipt. Outbox не удаляется, включая acked history command linkage.
- Effective acknowledgment только когда receipt revision включена в applied cursor.
  `syncSummary` исключает именно эти accepted IDs из pending counts, не все records.
- Pull/snapshot atomically меняют shadows/cursor + overlay локальных pending,
  сохраняя history/outbox и unknown local entities. Invalid FK/tree → SYNC_CONFLICT
  с rollback, без discard/repair. Server tombstone не воскрешается обычным patch.
- Старый terminal rejected overlay заменяется более новым confirmed local patch
  той же field group; rejected record остается durable/blocked. Новая правка получает
  новый ID, terminal payload не «исправляется» для повторной отправки.
- Versioned task.complete/reopen/cancel подтверждаются сервером. First complete включает
  economy_version=1/completion_id/reward_policy, reopen/cancel — economy_version=1.
  Старые envelopes без версии по-прежнему OPERATION_NOT_SUPPORTED, не переписываются
  и не повторяются. Legacy history без estimate дает explicit legacy_none/нулевой award.
  Новый confirmed status supersedes старый overlay, но не удаляет blocked record.
- Supported status ждет предыдущей команды того же task/receipt/pull и не обходит retry.
  Ledger/history/character применяются отдельными таблицами в общей transaction с shadows/cursor.
  Subject key снимает pending независимо от победившего device/completion ID. Raw receipt
  без cursor не balance confirmation. Read-only economy validation проверяет totals/links/immutable
  snapshots, snapshot omissions откатываются без discard. Stats/levels/purchases/recurrence вне среза.
- Pause/cancel/offline не блокируют локальное редактирование. Server commit возможен
  до cancel, frozen retry безопасен. Root/registry/binding сверяются перед network cycle.
  Service worker не делает транспорт; mobile background guarantees нет.

## Сортировка и backup

```ts
const expected = (await db.tasks.get(task.id))!;
await commands.reorderTask(task.id, {
  expected,
  placement: { project_id: null, section_id: null, parent_task_id: null },
  anchor: null, // Or the full expected snapshot of the destination sibling.
  side: "before", // null/before = start, null/after = end.
});

import { exportLocalBackup, restoreLocalBackup } from "./backup";
import { parseBackup, serializeBackup } from "../backup/client";
const json = await serializeBackup(await exportLocalBackup(db, identity));
const reviewed = await parseBackup(json);
await restoreLocalBackup(reviewed, identity); // Explicit user confirmation is required in UI.
```

`reorderTask` проверяет source/anchor snapshots под write lock; stale → STALE_EDIT,
subtree placement + order/rebalance + outbox + HLC атомарны. Drag только siblings;
menu предоставляет полный placement и позицию без drag.

Backup entry читает все tables одной transaction и валидирует strict format,
FK/tree/unique history/outbox/device/revisions; parse/serialize/semantic compare
в browser Worker. 25 MiB / 50 000 records. Import только exact restore в пустую или
идентичную source-workspace DB. Conflict не overwrites; target commit предшествует
registry CAS. Неудачный CAS оставляет восстановленную изолированную DB для повтора.
IDs/meta/history/sending сохраняются, исходная DB не удаляется; HTTP replay нет.
Browser UI блокирует запись при смене registry, держит drafts до явного reload.
`lib/auth/` управляет root credential и явным access-test bootstrap, не через
local commands/outbox. `runSync` также делает bootstrap, только после opt-in.
Workspace DB v4/registry v1, local IDs/history/queue не сбрасываются и не переименовываются.
Credentials не входят в task backup; root copy отдельная. Несохраненный root блокирует
backup workspace switch и входит в предупреждение reload. Shared `lib/schema.ts`
включает Zod jitless до создания schemas, в том числе в Worker, без CSP unsafe-eval.
Format1 поддерживает прежние local-only schema2 копии. Format2 дополнительно включает
sync control/frozen requests/receipts, authoritative shadows/nonzero revisions и stamps.
Format3 дополнительно сохраняет четыре economy tables, включая local-only pending estimates.
Formats1/2 остаются readable/exact, пустые новые economy tables не меняют logical equality.
Exact restore сохраняет device ID; не enrollment нового устройства. После reload
automatic enabled sync требует отдельно сохраненного matching root, без него сети нет.
Frozen IDs/blocked local history сохраняются. Размер/record limits включают retained
outbox/requests/receipts, не только entities. Файл незашифрованный, может содержать
секреты в тексте; не логировать или коммитить его.

## Проверки

Из корня: `npm run test`, для watch — `npm run test:watch`.
Тесты используют isolated fake-indexeddb databases; их удаления/clear не являются
application cleanup. Real IndexedDB/offline/Worker/UI проверяются репозиторным
`npm run test:browser` после build (Playwright, изолированные contexts/preview).
Фактические результаты/ограничения — в `CLAUDE.md`, раздел 11.
