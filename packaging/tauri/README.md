# QuestLog Tauri 2 packaging

Desktop shell for QuestLog (atom 6.3.01). The web frontend is the existing
Vite build in `frontend/dist`; this crate adds only the native bridge:
vault filesystem commands (`vault_*`, canonicalize-containment) and the
git2 bridge (`git_*`), with credentials resolved from the OS keyring by
opaque `credentialRef` (never from `.git/config`).

## Layout

- `Cargo.toml` — library crate `questlog-vault-fs` (std core + optional
  `tauri`, `git2`, `os-secrets` features) and the `questlog` binary
  (`required-features = ["tauri"]`).
- `src/lib.rs` — modules plus the `app` entry (feature `tauri`) wiring all
  `vault_*`/`git_*` commands into `invoke_handler`.
- `src/main.rs` — binary entry point.
- `tauri.conf.json` — identifier `app.questlog.client`, window
  1280×820 (min 360×560) on `#09090B`, `withGlobalTauri: false`,
  `freezePrototype: true`, bundle targets `deb`, `rpm`, `appimage`,
  `nsis` (currentUser). CSP mirrors `deployment/Caddyfile` exactly
  (six AI provider origins + loopback Ollama; a `custom` endpoint origin
  must be added here by the operator, as with `AI_EXTRA_CONNECT_SRC`).
- `capabilities/default.json` — `core:default` only: no shell/fs/http
  plugins. All disk access goes through the app's own commands.
- `icons/` — generated geometric mark (dark canvas, signal-orange
  diamond): 32/128/256 PNG + ico from the 512 master.

## Build

```bash
# from the repository root, after `npm run build`
cargo install tauri-cli --version "^2"   # or use @tauri-apps/cli via npm
cargo tauri build --target x86_64-unknown-linux-gnu   # deb/rpm/AppImage
```

Desktop builds need the webkit2gtk-4.1 / libsoup-3 / gtk+-3 development
packages. The Windows `.exe` (NSIS) is produced by the release matrix
(6.3.03) on a Windows runner; it cannot be cross-built from this Linux
environment.

## Local verification state (2026-12-11)

This environment has no webkit2gtk-4.1/libsoup development pkg-config
files (runtime libraries only), so `--features tauri` compilation and
bundle builds are not runnable here. Verified instead: `cargo fmt`,
`cargo clippy` + `cargo test` of the std library (11/11), and
`cargo test --features git2` (vendored libgit2, 11/11). Full bundle
builds are part of the CI matrix in 6.3.03.
