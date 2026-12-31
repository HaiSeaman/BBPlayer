# BBPlayer 1.11.0

> 中文版: [RELEASE-NOTES-1.11.0.md](./RELEASE-NOTES-1.11.0.md)

**In one line**: a **lighter manual update check + full-module audit optimization & bug-fix** release — replaces background auto-download/install with a safer, leaner "silent check + in-app Quiet Glass prompt + open GitHub Releases page" flow (`updater.js` trimmed by 75 lines), and resolves issues across stale fallback races, leftover music cover art, Windows path case deduplication, subtitle blank lines with spaces, narrow-window toast clipping, muted text contrast, and layered `Esc` dismissal. Headless renderer checks grow to **68 items**.

---

## 🔄 Update Check Redesign (Lighter, Safer, Simpler)

- **No more background auto-download or auto-install**: 8 seconds after launch, BBPlayer silently checks the latest formal GitHub Release; **when up to date, offline, timed out, rate-limited, or when a release is a draft/prerelease, nothing interrupts you**.
- **In-app "Quiet Glass" prompt**: when a newer stable release is found, a compact theme-aware dialog appears (2 px rainbow top accent, no second `backdrop-filter`, does not steal fullscreen focus), showing current and latest versions and supporting `Esc` to dismiss.
- **Fixed safe destination**: clicking **"前往更新"** opens the hard-coded release URL (`https://github.com/HaiSeaman/BBPlayer/releases/latest`) in your default browser for manual download — zero `.part` temp files, zero installer spawning, zero antivirus false positives.
- **Edge-case hardening**: version comparison now checks the full numeric length (handles `1.10.3.1 > 1.10.3`); if the main window closes within the first 8 seconds while another player window stays open, the notification falls back cleanly to an alive window.

---

## 🐞 Bug Fixes

- **Prevent stale fallback transcode bleed-through** (`main.js`): late `force` requests (`audiofix` / `transcode`) from a previous video are rejected when the window has already switched, preventing wasted CPU, bogus progress bars, and bogus failure toasts on the new video.
- **No leftover cover art during track/video switches** (`renderer.js`): `loadAndPlayVideo()` immediately exits music mode once a new source is ready; `enterMusicMode()` hides and clears the previous cover art before async cover lookup completes.
- **Case/slash-normalized Windows path keys** (`renderer.js`): paths such as `D:\Movie\a.mp4` and `d:/movie/A.mp4` now map to the same comparison key while keeping the original path for display and playback.
- **Subtitle parser resilience** (`renderer.js`): SRT/VTT blank lines containing spaces or tabs no longer swallow subsequent cues; ASS parsing now converts `\n` soft newlines and `\h` hard spaces properly.
- **Toast clipping fix for narrow windows** (`index.html`): `#global-toast` now caps width at `calc(100% - 48px)` with centered wrapping so long file-path errors stay readable at 480 px width.
- **Tighter probe resolution regex & stdout cap** (`converter.js`): avoids misreading label numbers like `12x34` as frame dimensions (which could lower transcode bitrate), and caps `stdoutBuf` at 64 KB against malformed output.
- **Rounded programmatic move comparison** (`main.js`): rounds target coordinates before comparing to `currentBounds` so sub-pixel diffs do not leave stale move-skip markers.
- **Screenshot draw error guard** (`renderer.js`): wraps `ctx.drawImage` in `try/catch`, immediately zeroes the canvas, and shows a clear failure toast instead of stalling on "capturing".

---

## ⚡ Performance & UX Polish

- **Single playlist render from history** (`renderer.js`): appends the history entry before toggling back to list view, cutting DOM rebuilds in half.
- **No float tails in volume + cached volume icon tier** (`renderer.js`): rounds volume to two decimals (preventing `1.1500000000000001`) and skips redundant SVG `innerHTML` writes within the same icon tier.
- **Layered `Esc` dismissal** (`renderer.js`): closes the update dialog first, then open popover menus / playlist drawer, and finally exits fullscreen.
- **Better contrast & Chinese font fallback** (`index.html`):
  - Light theme `--text-muted` darkened to `#5f6b7a` (**4.83:1** on `#eef2f7`, **5.43:1** on `#ffffff`);
  - Dark theme `--text-muted` lightened to `#8b9bb4` (**6.53:1** on `#11141b`, **7.06:1** on `#08090c`);
  - Added `"Microsoft YaHei UI", "Microsoft YaHei"` to the global font stack.

---

## 🧪 Verification

- `npm run verify` is fully green:
  - **25** extension checks passed;
  - Converter **39** checks passed (adds noisy resolution tag test);
  - Renderer **61 → 68** checks passed (adds Windows path normalization, subtitle blank-line/ASS handling, volume precision & icon caching, update dialog & layered `Esc`, single render on history click, music switch reset, and screenshot error guard);
  - Wiring & security contracts passed (locks `RELEASES_URL`, `activePreparePath`, and removal of auto-download logic).
- All 11 core & test JS files pass `node --check`; headless simulations verified all `updater.js` branches and `main.js` stale `force` filtering; `index.html` CSS braces are balanced (170/170), only **1** active `backdrop-filter` remains, and no duplicate IDs exist.
- Transcode cache limit remains **20 GB**.

---

## 📥 Install

- **BBPlayer Setup 1.11.0.exe** — Windows installer (file associations + desktop shortcut)
- **BBPlayer 1.11.0.exe** — single-file portable build (no install required)

Upgrading from 1.10.3 or earlier is a **direct overwrite** — settings, playlist, and watch history are preserved (no storage format changes).

## ⚠️ Honest Notes

- Binaries remain unsigned, so Windows SmartScreen may show a warning on first launch — click **"Run anyway"**.
- Per project rules, only headless verification and static/simulated checks were performed; no visible-GUI manual visual inspection was run.
- If your network times out or hits GitHub's unauthenticated API rate limit, the update check fails silently and never affects local playback.
