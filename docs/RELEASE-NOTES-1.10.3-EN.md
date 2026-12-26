# BBPlayer 1.10.3

> 中文版: [RELEASE-NOTES-1.10.3.md](./RELEASE-NOTES-1.10.3.md)

**In one line**: a **critical interaction fix + full-module audit hardening** release — fixes the unclickable minimize / maximize / close buttons in the default empty screen (the empty-state background still drags the window), and fixes six additional issues across the converter, subtitles, music mode, delayed viewport clicks, and corrupted history data. Headless checks are strengthened to **61 renderer items + 39 converter items**.

---

## 🐞 Critical Fix: Window Buttons Unclickable in Empty State

**What you saw**: on launch, before any video is loaded, the minimize, maximize, and close buttons at the top-right are visible but do nothing; the central "Select File / Open Folder" buttons still work.

**Why (plain terms)**: the empty state used a full-window OS drag region (`-webkit-app-region: drag`) so the window could be dragged from its background. On Windows this makes the whole window act like a caption bar — hit-testing returns `HTCAPTION`, so clicks are swallowed as window dragging and never reach the top-right buttons. The central buttons only worked because `.empty-actions` added its own `no-drag` exception, punching a hole in the drag region.

**Fix**:
- The empty state no longer uses the OS drag region; it now uses the project's existing JS pointer drag (`bindWindowDrag`, the same implementation as the titlebar and video surface). Dragging the window from the empty background still works, while `.empty-actions` buttons are excluded from dragging.
- Verified with a hidden-window system hit test: before the fix, all three button positions returned `HTCAPTION(2)`; after the fix they return `HTCLIENT(1)`. Injected clicks on all three buttons reach the main-process IPC handlers, and no console errors appear.
- Added a static anti-regression contract so `#empty-state` can never go back to a full-window `-webkit-app-region: drag`.

**Risk note**: only the empty-state background drag method changed; titlebar and video-surface dragging are untouched. Empty-state buttons and "Select File / Open Folder" were regression-verified.

---

## 🩹 Additional Fixes from the Full-Module Audit

### Converter (`converter.js`)
- **Missing decoder no longer retries five encoders**: when ffmpeg cannot decode the source (e.g. RealAudio `Decoder (codec ra_144) not found`), a fast failure used to be treated as an encoder problem by the "failed within 3 seconds → try next encoder" branch. It is now classified as a non-retryable input/decoder error and fails immediately.
- **Long transcode progress keeps its tier label**: real progress events now include `tier`, so the UI keeps showing "Remuxing / Converting audio / Re-encoding… 45%" instead of falling back to a generic "Converting format" midway.

### Renderer & Interaction (`renderer.js`)
- **Delayed viewport click no longer hits a newly loaded video**: a single click on the video waits 250 ms before toggling play/pause (to leave room for double-click fullscreen). That pending click is now cancelled on file switch, player reset, or any pointer-down outside the video within those 250 ms, so it can no longer toggle playback after switching or clicking another control.
- **Music mode no longer shows external subtitles**: audio-only mp4/mkv files entering music mode immediately hide the subtitle overlay and skip same-name subtitle auto-loading (including the "auto-loaded subtitle" toast).
- **Complete subtitle drag failure feedback**: mixed video + subtitle drops now show a failure toast when subtitle decoding fails; dropping an empty/undecodable subtitle also gives a clear failure message instead of staying silent.
- **Corrupted history no longer poisons resume**: `loadHistory()` filters out `Infinity` / negative / non-finite progress values, and `checkHistoryResume()` verifies finiteness, so bad stored data cannot show `00:00` or seek to an invalid position.

### Page Styles (`index.html`)
- `#empty-state` is now `no-drag`, and the no-longer-needed standalone `.empty-actions` no-drag rule was removed. Theme background and layout of the empty state are unchanged.

---

## 🧪 Verification & Anti-Regression

- `npm run verify` is fully green: 25 extension checks, converter **39 items**, renderer **58 → 61 items**, and all wiring/anti-regression contracts.
- Renderer checks added: mixed-drop subtitle failure toast, subtitles hidden in music mode, pending click cancelled on file switch; existing history/reset checks now also assert non-finite progress filtering and `clickTimer` cleanup.
- Converter checks added: missing-decoder classification and tier carried by progress events.
- Hidden-window headless Electron diagnostics: `WM_NCHITTEST` changed from `HTCAPTION(2)` to `HTCLIENT(1)`, click chain and empty-state buttons verified, console error-free.
- All modified files pass `node --check` syntax checks and editor diagnostics.

---

## 📥 Install

- **BBPlayer Setup 1.10.3.exe** — Windows installer (file associations + desktop shortcut)
- **BBPlayer 1.10.3.exe** — single-file portable build (no install required)

Upgrading from 1.10.2 or earlier is a **direct overwrite** — settings, playlist, and watch history are preserved (no storage format changes in this version).

## ⚠️ Honest Notes

- Binaries remain **unsigned**, so Windows SmartScreen may prompt once on first launch — click **"Run anyway"**.
- Per project rules, only headless checks (including hidden-window Electron diagnostics) and syntax checks were run; no visible-UI manual visual verification was performed.
- Pure keyboard access to custom menu items and playlist rows remains unaddressed; multi-window settings/history continue to use field-level merges and deletion receipts.
