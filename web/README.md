# nibbler-web

Browser + Tailscale Serve bridge for [Nibbler](https://github.com/rooklift/nibbler) with built-in **Chessnut Pro (USB/BLE) & Chessnut Evo (`wss://`)** e-board support — requiring **zero modifications** to upstream Nibbler files and **zero npm dependencies**.

## Architecture

- [`server.mjs`](./server.mjs): Zero-dependency Node ESM HTTP + SSE server (`127.0.0.1:8784` by default) that serves `files/src/`, injects a per-session 256-bit token + bootstrap payload + mobile viewport/text-scale meta tags + CSP, dynamically bundles `files/src/modules/*.js`, exposes sandboxed `/api/fs/*` and `/api/asset`, and manages UCI engine child processes via `/api/engine/{start,send,stop}` + `/api/events` SSE with orphaned/idle/max-search-duration engine reaping.
- [`security.mjs`](./security.mjs): DNS-rebinding `Host` allowlist, `Origin` validation, `Sec-Fetch-Site` Fetch Metadata checks, constant-time session token verification, and security response headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`).
- [`path_guard.mjs`](./path_guard.mjs): Canonical `realpathSync` sandbox across `--data-dir`, `--docs-dir`, read-only `--engine-dir` entries, and `files/src/`, with `--read-only` support.
- [`shim.js`](./shim.js): Browser-side Electron/Node compatibility layer (`fs`, `path`, `child_process`, `readline`, `Buffer`, `electron.ipcRenderer`, `images`, `require()`), plus `pagehide` keepalive engine stop and `pageshow` bfcache SSE reconnect.
- [`menubar.js`](./menubar.js) & [`dialog.js`](./dialog.js): HTML top menu bar (with compact `☰ Menu` mode on narrow viewports), keyboard shortcuts, and sandboxed file open/save/upload/download modals replacing Electron's native menus and dialogs.
- [`layout.js`](./layout.js): Responsive layout manager (`Auto`, `Board + Tabs`, `Split`, `Stacked`), touch-friendly `UI Size & Touch Targets` scaling (`Auto` with `(pointer: coarse)` detection, `Compact`, `Normal`, `Tablet`, `Large`), auto-fitted board sizing, touch navigation strip, and right-column `Analysis` / `Moves` / `FEN` tabs.
- [`eboard.js`](./eboard.js): Browser-native Chessnut Pro/Air/Go (WebHID USB & Web Bluetooth) and Chessnut Evo (`wss://`) support with board reconciliation, RGB move/mismatch/hint LEDs, 3-way orientation (`White`/`Black`/`Auto`), 1-second King-lift top-move hints, and WebAudio cues.

## Usage

```bash
node web/server.mjs \
  --host 127.0.0.1 \
  --port 8784 \
  --data-dir ~/.local/share/nibbler-web \
  --docs-dir ~/chess/pgn \
  --engine-dir ~/.local/bin
```

## Tests

```bash
node --test web/server.test.mjs

# Opt-in Android Emulator E2E smoke test (requires adb + an Android AVD)
node web/test-android-emulator.mjs
```
