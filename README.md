# LogStream 50K (Lite): Zero-Jank Virtualized Log Inspector

A pure HTML, CSS, and JavaScript log inspector. It loads 50,000 logs, streams 25 new logs per second, and never has more than 60 `.log-row` nodes in the DOM.

No frameworks, no build step, no external libraries.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Layout: topbar, live stats, filter and search toolbar, virtual viewer, incident rail |
| `styles.css` | Theme (cream, plum, pink, lavender, sage), fixed row height, `will-change: transform` |
| `generator.js` | Synthetic log source. Exposes `LogGenerator.createLog()` and `createBatch()` |
| `app.js` | Virtual scroller, streaming, eased auto-scroll, filters, regex safety, match navigation, incident rail |

## Running it

Open `index.html` in a browser. No server is needed.

For a local server:

```bash
cd logstream
python3 -m http.server 8080
# open http://localhost:8080
```

The regex worker is created from a Blob URL, not a separate file. That keeps it working when the page is opened directly from disk (`file://`), where browsers often block workers loaded from a file path.

## Checkpoint mapping

**Checkpoint 1 (100 pts): virtualized list and hard DOM cap**

- 50,000 logs load at startup. `state.logs` holds them and `state.filtered` is the list the viewer scrolls.
- The spacer is `filtered.length * ROW_H` tall, so the scrollbar is accurate.
- `render()` paints a window of a fixed pool of rows and translates the rows layer to `start * ROW_H`.
- 25 logs per second arrive through a `requestAnimationFrame` accumulator in `streamFrame()`.
- Pause/Resume is `togglePause()`.
- The stats bar shows Total Logs, Filtered Count, and Rendered DOM nodes (`document.querySelectorAll('.log-row').length`).

**Checkpoint 2 (100 pts): sticky auto-scroll, filtering, jump-to-match**

- While pinned, new logs call `startFollow()`, which runs one eased `requestAnimationFrame` glide to the bottom. See "Smooth auto-scroll" below.
- Upward user intent is detected by the scroll listener and by `wheel`, `touchmove`, and `keydown` handlers. Pinning clears at once, any glide is cancelled, and "Jump to Latest" appears.
- Level filters are the `.chip[data-level]` buttons, handled by `onLevelToggle()`.
- Keyword search is live (debounced 120 ms). It supports Regex with validation and timeouts. Matches are highlighted with `<mark>`.
- Next and Previous Match are `gotoMatch(dir)`.

**Optional: Regex with safety**

- Regex is vetted before it runs. See "Regex safety" below.

**Feature added: incident rail**

- A thin density strip beside the log list shows where ERROR and WARN logs cluster across the whole stream. Clicking it jumps there. See "Incident rail" below.

## Virtualization approach

```
scroller (overflow-y: auto, max-height 1100px = 50 rows)
└── spacer (height = filtered.length × 22px)           ← accurate scrollbar
    └── rows (position: absolute; transform: translate3d(0, start×22px, 0))
        └── .log-row × poolSize (≤ 60, reused)         ← the only nodes that exist
```

Each frame, `render()` computes:

```
first = floor(scrollTop / ROW_H)
start = max(0, first − OVERSCAN)                 // OVERSCAN = 5
start = min(start, total − poolSize)             // keep the pool full near the bottom
```

It then repaints pool row `i` with `filtered[start + i]`. Scrolling creates and removes no DOM nodes. It only rewrites text in existing nodes, and only when the row's signature (log id plus query version) has changed.

Text is written with `textContent` and `createTextNode`. There is no `innerHTML` anywhere, so log messages cannot inject markup.

## Smooth auto-scroll

Setting `behavior: "smooth"` on every incoming log would start a new animation for each of the 25 logs per second, and the browser would keep cancelling and restarting them. The app avoids that:

- `appendLogs()` calls `startFollow()`. The call is idempotent. If a glide is already running, the call does nothing, so a burst of logs shares a single loop.
- `followStep()` closes 22% of the remaining gap each frame (`FOLLOW_EASE`) and snaps the last 2 px. The viewport eases to the newest log without jumping.
- `prefers-reduced-motion` is respected. When it is set, the glide snaps instantly.
- User intent cancels the glide right away. `setPinned(false)` calls `cancelAnimationFrame`, so the user's scroll always wins.

## Regex safety

Regex search can freeze the page with catastrophic backtracking, for example `(a+)+$` against a long non-matching line. The app guards against this in three layers.

1. **Pattern vetting (`vetPattern`).** Before anything runs, the pattern is rejected if it:
   - is longer than 80 characters,
   - uses backreferences (`\1`, `\k<name>`), which can backtrack badly,
   - has more than 6 quantifiers,
   - has a quantified group that is itself quantified, such as `(a+)+` or `(.*)*`, which is the classic blow-up.

   Rejections show a short label ("Blocked") with the reason in the tooltip. Invalid syntax shows "Invalid regex" with the browser's message.

2. **Web Worker scan with a timeout (`startScan`).** The full-history scan (about 50,000 messages) runs in a worker. If it has not finished in 400 ms, `onScanTimeout()` terminates the worker and reports "Timed out". The main thread is never blocked, and the runaway work is actually stopped. The worker is rebuilt on the next search.

   The scan works on a snapshot of the logs. If logs are appended or trimmed while the scan is running, the result still maps correctly, and logs that arrived after the snapshot are tested on the main thread.

3. **Live logs on the main thread, with the vetted pattern only.** The 25 new logs per second are tested synchronously. Because vetting blocks the known blow-up shapes and caps quantifiers, each test is bounded in practice.

If `Worker` is unavailable, or the worker crashes, the app falls back to the main thread. That fallback is safe because the pattern has already passed vetting.

Literal (non-regex) search is not affected. It always runs synchronously on the main thread with an escaped pattern.

## Incident rail

A 14 px canvas beside the log list draws error and warning density across the whole filtered stream.

- The stream is split into buckets of 200 logs. Each bucket is one horizontal band. Warnings are apricot and errors are pink, and a bucket with both shows as pink.
- The lavender window marks the rows currently visible, so the user can see where they are in the whole history.
- Clicking the rail calls `railClick()`, which maps the click's y position to a log position and centres that position in the viewport.

Counts are kept per bucket. Appends update one bucket in O(1), and a full rebuild happens only on filter changes or trims. Drawing is O(buckets) per frame, which is at most a few hundred fills.

Why it matters: with 120,000 logs, a scrollbar cannot show where an incident happened. The rail does, and it stays correct under the level filter.

---

## Answers to the README questions

### Question 01: How do you update `.log-row` elements on scroll? Fixed pool or re-render? How do you guarantee ≤ 60 nodes at any zoom level?

**I reuse a fixed pool of nodes.** The scroll path never calls `createElement`.

- `makeRow()` builds a row. It is the only place rows are constructed.
- `ensurePool(size)` is the only place rows are added or removed. It runs at init and whenever the viewport resizes (via `ResizeObserver`).
- `render()` repaints existing rows. `paint(row, log, pos, currentPos)` rewrites a row's text only when `row._sig` changes, so unchanged rows cost no work.

**The cap holds at any zoom level for three reasons:**

1. **CSS caps the viewport height.** `.scroller { max-height: 1100px }` equals 50 rows. Zooming out makes the window taller in CSS pixels, but the viewer stays at 1100 px.
2. **The pool size is derived from the viewport and clamped.** `computePoolSize()` returns `min(MAX_POOL, ceil(clientHeight / ROW_H) + 2 × OVERSCAN)`. At maximum viewport height that is `min(60, 50 + 10) = 60`.
3. **`ensurePool()` clamps again** with `Math.min(MAX_POOL, …)`, as defense in depth. No code path can exceed 60.

The stats bar reads `document.querySelectorAll('.log-row').length` live, so the cap can be checked by eye.

### Question 02: How does the code tell your scrolling up from auto-scroll? How does Next Match compute the exact scrollTop when a level filter is on?

**Telling user scroll from auto-scroll.** Auto-scroll is one specific operation. It runs only through `startFollow()` and `followStep()`, only while `state.pinned === true`, and it only ever moves `scrollTop` down toward `maxScroll()`. Upward movement can therefore only come from the user. The code detects it in four ways:

- **Scroll event:** in the `scroll` listener, if `scrollTop` drops more than 1 px below `state.lastScrollTop`, the user has scrolled up, so `setPinned(false)` runs. If `atBottom()` is true, the viewer is pinned again.
- **Input intent:** `wheel` with a negative `deltaY`, a finger moving down on `touchmove`, or ArrowUp, PageUp, or Home all unpin immediately. This matters because a scroll event may not have fired yet when a new log arrives.
- **Glide cancellation:** `setPinned(false)` calls `cancelAnimationFrame(state.followRaf)`, so an in-flight glide stops on the first user input.
- **Programmatic scrolls go through `setScroll()`,** which updates `state.lastScrollTop` right after writing `scrollTop`. Our own moves never look like user moves.

While unpinned, new logs only increment `newWhileUnpinned`, which feeds the "Jump to Latest · N new" badge. The viewport does not move, so rows the user is reading do not drift.

**Next Match with a level filter.** `state.matches` stores positions inside `state.filtered`, the level-filtered array, not positions in `state.logs`. `rebuildFiltered()` recomputes those positions in one pass whenever the filter or the query changes. `gotoMatch(dir)` then computes:

```js
scrollToTop(m[idx] * ROW_H - (scroller.clientHeight - ROW_H) / 2);
```

Here `m[idx]` is the row's index in the visible, filtered list. Its offset is therefore exact, and the row is centred. Hidden levels take no space, so the jump lands on the right row.

When a level filter changes while the user is reading history, `onLevelToggle()` records the log id at the top of the viewport (`topVisibleId()`) and restores it afterward with a binary search (`lowerBound`) over the new `filtered` array. The same log stays at the top after the filter changes.

---

## Performance and memory notes

- **Initial load.** About 50,000 small objects are created in `gen.createBatch`. This is the one synchronous block at startup, typically tens of milliseconds.
- **Streaming.** Each frame does at most a few `createLog` calls and one `appendLogs`. That is O(batch size) plus one spacer write. Render work is capped at 60 rows.
- **Regex scans.** The full-history scan runs off the main thread. The main thread only does the O(1) work of cloning the message array and reading the reply.
- **Memory.** `MAX_LOGS = 120000`. Past that, the oldest 20,000 logs are trimmed in one `splice`. The hit set is pruned to match, and `filtered` is rebuilt. Trimming preserves the reader's position when they are not pinned. It happens about once every 14 minutes at 25 logs per second.
- **Console.** The app logs nothing in the normal path. Worker errors are caught and fall back to the main thread.

## Known limitations

- The regex worker is terminated on timeout, but a single very large message can still take a while to scan before the timeout fires. Messages in this app are short, so this does not occur in practice.
- The live per-message test runs on the main thread. Vetting bounds the cost, but it does not make every pattern linear-time. A timeout-guarded live test would need a worker round trip per log batch, and that trade-off was not worth it at 25 logs per second.
- Search matches only the message text, not the service name.
- The synthetic generator is random. Real logs would come from a WebSocket or SSE feed that calls `appendLogs()`.
- The rail uses 200-log buckets, so very fine clusters within one bucket are merged.

## Deploying

The app is static and can be deployed to any static host:

- **GitHub Pages:** push the folder to a repo, then enable Pages on the `main` branch.
- **Netlify:** drag the `logstream` folder onto the Netlify drop page.

Add the live URL, screenshots, or a short screen recording to this README before submitting.

## Screenshots

1. Initial Dashboard

![InitialDashboard](screenshots/InitialDashboard.png)

2. Log Level Filtering

![InfoFilter](screenshots/InfoFilter.png)
![WarnFilter](screenshots/WarnFilter.png)
![ErrorFilter](screenshots/ErrorFilter.png)
![DebugFilter](screenshots/DebugFilter.png)

3. Search Result

![SearchResult](screenshots/SearchResult.png)

4. DOM Limit Proof

![DOM](screenshots/DOM.png)

5. Zoom / Responsive Test

![Mobile](screenshots/Mobile.png)
![Ipad](screenshots/Ipad.png)

## Screen Recording
https://github.com/user-attachments/assets/691f38a8-1cad-4f55-bc10-1f7d0918a815

## Live Demo
https://antara36.github.io/LogStream-50K-Lite-/

## Source Code
https://github.com/antara36/LogStream-50K-Lite-.git

## Deploying Your Own Copy
1. Fork or clone this repository.
2. Go to **Settings → Pages** in your GitHub repository.
3. Under **Branch**, select `main` and `/ (root)`, then click **Save**.
