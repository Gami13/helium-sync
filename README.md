# Helium Sync

Self-hosted full sync stack for **Helium** (ungoogled Chromium) across Windows machines (`gami` and `gamipc`).

## Components

1. **Self-Hosted Sync API (`server-go/`)** — Deployed to `/home/gami/containers/helium-sync` on `home.gami.ovh` (`127.0.0.1:8087`, exposed via Caddy at `https://sync.gami.ovh`).
   - Zero-dependency Go HTTP server (`main.go`, 13.8 MB multi-stage Docker image) with in-memory caching + atomic JSON write-through, constant-time Bearer token auth (`HELIUM_SYNC_TOKEN`), CORS for `chrome-extension://*`, optimistic concurrency (`409 Conflict`) for bookmarks, and graceful shutdown.
   - Endpoints: `GET /health`, `GET/PUT /api/v1/tabs/{device}`, `GET/PUT /api/v1/bookmarks`, `GET/PUT /api/v1/extensions/{device}`.
2. **Helium MV3 Extension (`extension/`)** — TypeScript Manifest V3 extension (`src/background.ts`, `src/popup.ts`, `src/types.ts`) built with `bun run build` and styled with Catppuccin Mocha.
   - Real-time sync for **open tabs** (per-device, window-grouped, pinned & tab groups, 1-click reopen), **bookmarks** (normalized tree with merge on conflict), and **installed extensions** (diff + 1-click Chrome Web Store install + enable/disable toggle).
3. **Manual Companion Sync Script (managed in `chezmoi`)** — Lives at `C:\Users\gamin\.config\dotfiles\scripts\sync-helium-profile.ts` (deployed to `~/scripts/sync-helium-profile.ts` via `chezmoi apply`).
   - Run manually when Helium is closed (no background scheduled tasks):
     ```powershell
     node ~/scripts/sync-helium-profile.ts --sync       # bidirectional (default)
     node ~/scripts/sync-helium-profile.ts --dry-run    # preview changes
     node ~/scripts/sync-helium-profile.ts --push       # push local -> Syncthing
     node ~/scripts/sync-helium-profile.ts --pull       # pull Syncthing -> local (auto-backups first)
     ```
   - Syncs 15 allowlisted safe `Preferences` keys (`helium.*`, `vertical_tabs`, `toolbar`, `bookmark_bar.*`, `browser.theme`, `extensions.pinned_extensions`, search provider, etc.) and per-extension LevelDB settings via `~/Syncthing/helium-sync/`.

## Building the Extension

```powershell
cd extension
bun install
bun run typecheck
bun run build
```

Then click **Reload** on Helium Sync in `chrome://extensions`.
