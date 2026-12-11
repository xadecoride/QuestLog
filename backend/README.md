
## Legacy profile (`legacy-http-sync`, atom 6.4.01)

This Go server + root-key auth is now an **optional legacy profile**, not
part of the default user path. The web app defaults to Vault Mode
(`VITE_ENABLE_LEGACY_HTTP_SYNC` unset/false): no health polling, no sync
runner network activity, no auth/sync panels. Enable the legacy profile at
build time with `VITE_ENABLE_LEGACY_HTTP_SYNC=true` to restore the previous
server-sync UX. CI keeps a dedicated backend job (`go -C backend test -race
./...`) so the legacy server stays regression-tested, but user data in
Vault Mode lives entirely in local Markdown files (see `../MIGRATION.md`).

## Running the legacy server

```bash
go -C backend run ./cmd/server   # listens on HOST:PORT (default 127.0.0.1:8080)
```

Pair it with a frontend built with `VITE_ENABLE_LEGACY_HTTP_SYNC=true`.
Without that flag the web app never calls this server.
