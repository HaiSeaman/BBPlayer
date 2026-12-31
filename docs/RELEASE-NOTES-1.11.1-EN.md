# BBPlayer 1.11.1

> 中文版: [RELEASE-NOTES-1.11.1.md](./RELEASE-NOTES-1.11.1.md)

**In one line**: a targeted fix for GitHub Issue [#1](https://github.com/HaiSeaman/BBPlayer/issues/1) (**window gradually grows while dragging at Windows DPI scaling > 100%**) plus window-bounds hardening — root-caused to Electron `v44.7.0`'s `win.setPosition()` calling `SetBounds(pos, GetSize())` under fractional scaling (125% / 150% / 175%), removed every `win.setPosition()` call in favor of a tracked logical window size with `win.setBounds()`, and fixed 3 edge-case bugs found during full review.

---

## 🐞 Bug Fixes

- **Fix window gradually growing while dragging at fractional DPI scaling (Issue #1)** (`main.js`):
  - **Actual root cause**: slightly different from the initial report hypothesis — `bindWindowDrag` in `renderer.js` only reads `window.screenX / screenY` once on `pointerdown`, not per frame. The real culprit is Electron `v44.7.0`'s `NativeWindow::SetPosition(pos)`, which internally invokes `SetBounds(gfx::Rect(pos, GetSize()))`. At 125% / 150% / 175% scaling, Chromium's `ScaleToEnclosingRect` round-trip inflates bounds by 0–2 px even without `setAspectRatio`.
  - **Fix**: tracks each window's baseline logical size via `windowLogicalSizes`, manual edge-resize state via `userResizingWindows`, synchronous move calls via `inProgrammaticMove`, and filters 1–3 px non-manual DPI jitter with `DPI_JITTER_TOLERANCE = 3`. `window-move` no longer reads `win.getBounds()` every frame — it clamps against the tracked size, blocks dragging while minimized, and calls `win.setBounds()` with constant `{ width, height }`, breaking the growth feedback loop.
- **Combine video auto-fit resize + move and stop restart drift** (`main.js`):
  - `resize-window-to-video` merges separate `win.setSize()` + `win.setPosition()` calls into a single `win.setBounds()`, eliminating an extra DPI round-trip and visual flash;
  - Secondary player-window cascading placement also uses `win.setBounds()` (zero `win.setPosition()` calls remain in `main.js`);
  - `writeWindowState` keeps `getNormalBounds()` for maximized/minimized states while preferring `windowLogicalSizes` for persisted `width` / `height`, avoiding 1–2 px growth per restart on fractional DPI displays (related to Electron `#55245`).
- **Share size-tracking across all windows and preserve 1 px manual resizes** (`main.js`):
  - `resize`, `resized`, `maximize`, `unmaximize`, and fullscreen cleanup listeners now apply to both main and secondary windows; Snap/keyboard splits update immediately, and releasing a manual edge resize (`resized`) records even a 1 px change.
- **3 additional edge-case bugs fixed during review**:
  1. `resize-window-to-video` while minimized (`main.js`): now guards `win.isMinimized()` so Windows placeholder coordinates (`-32000`) are never fed to `setBounds` or baseline size; the aspect ratio lock is still preserved.
  2. Secondary window (`!isMain`) stale resize flags after `maximize` / `unmaximize` (`main.js`): moved flag cleanup to the shared listener block so all windows behave consistently.
  3. Pending `requestAnimationFrame` not cancelled on drag release / `blur` (`renderer.js`): `bindWindowDrag` now tracks `rafId` — normal `pointerup` cancels the pending `rAF` and synchronously flushes the final position, while `pointercancel` / `blur` cancels it outright to prevent stray post-blur moves.

---

## 🧪 Verification

- **Static regression contract** (`verify-wiring.js`): forbids `.setPosition(` in `main.js`, locks `windowLogicalSizes`, `userResizingWindows`, `inProgrammaticMove`, and `getStableWindowSize`, and ensures `window-move` calls `win.setBounds(` without per-frame `win.getBounds(`.
- **Syntax checks**: `node --check` passed for `main.js` and `renderer.js`.
- **Headless behavioral simulation**: ran real `main.js` code in Node `vm` against a 32-bit float `ScaleToEnclosingRect` model:
  - **16/16 checks passed** (60-frame drags at 1.0 / 1.25 / 1.5 / 1.75 / 2.0 stay flat, A/B control shows old `setPosition` grows to `1046×703` in 30 frames at 1.75, bounds clamping & NaN/Infinity/state guards, sync +4 px / async +3 px jitter filtering, manual resize including 1 px tweak & `Esc` cancel, Windows Snap sync, single `setBounds` auto-fit with zero stale targets, minimized aspect-lock guard, secondary window cascade & cleanup, restart-drift-free state persistence);
  - `renderer.js` `bindWindowDrag` passed headless tests for `onUp` synchronous flush and `blur` / `onCancel` `rAF` cancellation.
- **`npm run verify` green**: **25** extension checks, **39** converter checks (real-sample test skipped without `BB_SAMPLES`), **68** renderer checks, and full end-to-end wiring checks passed.
- Transcode cache limit remains **20 GB**; no storage format changes.

---

## 📥 Install

- **BBPlayer Setup 1.11.1.exe** — Windows installer (file associations + desktop shortcut)
- **BBPlayer 1.11.1.exe** — single-file portable build (no install required)

Upgrading from 1.11.0 or earlier is a **direct overwrite** — settings, playlist, and watch history are preserved.

## ⚠️ Honest Notes

- Binaries remain unsigned, so Windows SmartScreen may show a warning on first launch — click **"Run anyway"**.
- Per project rules, only headless automated checks and simulations were executed; no visible-GUI testing was performed on real 125% / 150% / 175% or mixed-DPI multi-monitor hardware. If you still see jumping or growth across monitors or with locked aspect ratio, please report back in Issues.
