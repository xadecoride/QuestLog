
## Legacy profile (`legacy-http-sync`, atom 6.4.01)

This Go server + root-key auth is now an **optional legacy profile**, not
part of the default user path. The web app defaults to Vault Mode
(`VITE_ENABLE_LEGACY_HTTP_SYNC` unset/false): no health polling, no sync
runner network activity, no auth/sync panels. Enable the legacy profile at
build time with `VITE_ENABLE_LEGACY_HTTP_SYNC=true` to restore the previous
server-sync UX. CI keeps a dedicated backend job (`go -C backend test -race
./...`) so the legacy server stays regression-tested.

**Audit note (2026-12-18):** the Markdown Vault layer, migration wizard and
Git panel exist, but the main task UI still reads/writes IndexedDB
(`questlog::<workspace_id>`); creating a Vault does not make task CRUD file-backed
yet. See `../AUDIT_REPORT.md` and `../MIGRATION.md` for the exact boundary.

## Running the legacy server

```bash
go -C backend run ./cmd/server   # listens on HOST:PORT (default 127.0.0.1:8080)
```

Pair it with a frontend built with `VITE_ENABLE_LEGACY_HTTP_SYNC=true`.
Without that flag the web app never calls this server.
