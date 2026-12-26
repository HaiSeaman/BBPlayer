# BBPlayer 1.10.2

> 中文版: [RELEASE-NOTES-1.10.2.md](./RELEASE-NOTES-1.10.2.md)

**In one line**: a **lighter startup and steadier runtime** release — the pointless startup FFmpeg probe is gone, cache cleanup and update checks are deferred, and the audio engine is only created on first play/volume change (fixing first-play volume blips and accidental wake-ups while paused). This release also fixes dozens of edge-case bugs found in a full code audit across the main process, converter, renderer, and UI, and prevents multi-window settings/history from overwriting each other.

---

## ⚡ Startup & Smoothness

1. **No FFmpeg probe during startup**: previously every launch spawned an `ffmpeg -version` child process; now it is checked lazily the first time probing/conversion is really needed, while a missing converter still reports a clear error.
2. **Startup chores deferred**: converter cache cleanup runs 5 seconds after launch and the silent update check 8 seconds in, so neither competes with first-frame rendering or input latency.
3. **Audio gain pipeline created on first play/volume change**: no `new AudioContext()` during startup (including the post-first-frame idle callback), eliminating the 80–90 ms hitch right after opening the app. The initial gain matches the saved volume, so muted/low-volume users no longer hear a full-volume blip on first play.
4. **Idle audio sleep actually stays asleep**: after 8 seconds paused, `AudioContext` suspends; changing volume with the wheel/slider while paused no longer wakes it up to burn audio resources. Playback wakes it again.
5. **More accurate window-state memory**: closing the main window while minimized no longer saves minimized placeholder coordinates; async state writes use a serialized version queue so stale writes cannot overwrite the final close-time state.
6. **Cleaner track changes**: the previous cover's inline background/glow is cleared as soon as the next track starts, even if the new cover image fails to load.

## 🩹 Full-Audit Bug Fixes

### Main process
- `media:prepare` now tags non-force requests with a sequence number, so a stale stat that resolves after a newer selection (A→B) is discarded instead of racing into conversion/progress or stealing the pinned product.
- `second-instance` resolves relative paths against the launching instance's working directory.
- When file requests exceed the 16-window cap at least the main window is focused as visible feedback.
- A maximized window can no longer be dragged via the custom titlebar.
- The updater calls the single-argument `showMessageBox` overload when no parent window is alive instead of passing explicit `undefined`.
- Shared minimum window size constants and command-line argument filtering helpers.

### Converter
- **Force tier (runtime fallback)** can no longer hit an old cached product after entering the queue; an old-product deletion failure is reported instead of silently reused.
- Cache fast paths now verify the generation after every await, so stale requests cannot pollute the currently-playing pinned product map.
- Currently-playing products are pinned (`pinnedProducts`) and never evicted even after 10+ minutes; failed unlinks no longer reduce the cached-size accounting.
- The 16 GB per-file cap now applies only to `transcode`; `remux` / `audiofix` copy tiers over 16 GB are no longer killed.
- Windows reserved device names with suffixes (`CON.backup.avi`, `NUL.2024.avi`, …) are prefixed to avoid device-path failures.
- Missing decoders (e.g. RealAudio `Decoder (codec ra_144) not found`) are no longer misclassified as encoder failures and retried five times; disk-full/read-only/permission/output errors fail fast.
- In-flight probe/encoder results no longer poison the cache after `ffmpegPath` changes; progress callback exceptions are caught; shutdown cancels queued probes so no ffmpeg is spawned during exit; dead exports/config removed.

### Renderer & UI
- Failed switches no longer clobber the previous video's `hasRealPath`; a `lastLoadedPlaylistIndex` restores the real playing item's index/highlight after rapid clicks or a failed history entry.
- `isVideoLoaded` resets on playback error, so dragging in a new file afterwards starts it immediately instead of staying on the failed black screen.
- Clicking a history item with an empty playlist now rebuilds real list entries instead of highlighting the "no videos" placeholder.
- Emptying the player also resets the bottom dock, open menus, idle timers, and stale mixed-drop subtitle registrations.
- Volume changes while paused no longer wake the suspended `AudioContext`; fixes a silent-playback race between the 8 s suspend and pressing play.
- A drag ending now swallows the browser's follow-up click/dblclick, so dragging twice in a row no longer triggers maximize/fullscreen; clicking dock buttons no longer flashes the titlebar.
- Subtitles: dropping a subtitle on an empty player shows a clear message instead of rendering it; the target video is locked before the subtitle dialog opens so auto-advancing cannot attach an old subtitle to a new episode; multiple mixed "video + subtitle" drops are stored in a Map without overwriting each other.
- Multi-window: settings writes merge only fields changed by this window instead of overwriting other windows with a stale snapshot; clearing/deleting history writes a cross-window receipt so another window playing that item no longer re-adds it on its next 5 s save.
- Removed impossible conditions (`video.src` always truthy checks, unconditional `prepareMedia` existence check) and unified filename/extension helper functions.

### Page styles (`index.html`)
- Light-theme empty state no longer renders dark text over a pure-black video background; the empty state now fills the container with the theme background.
- Short windows (≤520px high) compress and lift the empty state so "Open file / Open folder" are no longer covered by the dock at 480×320.
- Titlebar logo rainbow gradient uses percentage coordinates instead of object-bounding-box units; fixed small-button hover/active colors and the play button hover background.
- Hidden titlebar, control dock, and playlist drawer use `visibility: hidden` so they leave the Tab order while keeping their fade/slide transitions.
- Open playlist drawer reserves bottom padding for the floating dock; subtitles and resume toast moved above the dock; history view's clear button tooltip now says "Clear watch history"; removed dead spectrum CSS variables; infinite animations run once under `prefers-reduced-motion`.

## 🧪 Verification & Engineering Cleanup

- `npm run verify` passes: 25 extension checks, converter **37 → 39 items**, renderer **51 → 58 items**, and all wiring/anti-regression contracts.
- Default converter self-checks now cover output-size gating and progress reporting with self-generated samples and a clean cache each run; unreachable native-extension sample expectations removed; missing samples are skipped; sample path parsing and weak assertions fixed.
- Renderer checks add regression locks for lazy AudioContext creation, no first-play gain blip, idle-suspend volume behavior, failed-switch rollback, empty-list history click, multi-window storage, subtitle drag/token races, full reset, and error `isVideoLoaded` reset; dead test stubs removed.
- `verify-wiring.js`: counts `MAX_PLAYER_WINDOWS` after stripping comments, removes duplicated size assertions, and adds static contracts for deferred startup chores, no startup FFmpeg probe, lazy AudioContext, empty-state background, reduced-motion iteration count, hidden-element visibility, prepare request sequence, minimized `getNormalBounds`, working directory, `content-visibility`, AudioContext suspend, history delegation, and sync-write guard.
- `verify-exts.js` adds strict `all` concatenation equality and subtitle extension list sanity checks; packaged `app.asar` no longer includes build-only `build/icon.ico`; diagnostics tool cleans up duplicate calls and temp pages.
- README, developer docs, and bilingual release notes updated.

## 📥 Install

- **BBPlayer Setup 1.10.2.exe** — Windows installer (file associations + desktop shortcut)
- **BBPlayer 1.10.2.exe** — single-file portable build (no install required)

Upgrading from 1.10.1 or earlier is a **direct overwrite** — your **settings, playlist, and watch history are preserved** (one helper key for cross-window history receipts is added; older versions can ignore it).

## ⚠️ Honest Notes

- Binaries remain **unsigned**, so Windows SmartScreen may prompt once on first launch — click **"Run anyway"**.
- Per project rules, only headless checks and syntax checks were run; no interactive visual verification was performed. Subtitle/toast offsets and short-window layout are verified by box-model calculation and static contracts.
- Pure keyboard access to custom menu items and playlist rows remains unaddressed; multi-window settings/history now use field-level merges and deletion receipts instead of centralized main-process storage.
