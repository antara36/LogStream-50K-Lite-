/* app.js — LogStream 50K
 *
 * Data model
 *  - state.logs      every retained log, ascending by id
 *  - state.filtered  logs passing the level filter; this is the list the viewer scrolls
 *  - state.hitSet    ids of logs whose message matches the search
 *  - state.matches   positions inside state.filtered that are search hits
 *  - state.pool      fixed pool of .log-row nodes, reused on every scroll
 *
 * Rendering
 *  - spacer height = filtered.length * ROW_H, so the scrollbar is accurate
 *  - rows layer is translated to start * ROW_H; only the visible slice is painted
 *
 * Regex safety
 *  - vetPattern() rejects long patterns, backreferences, nested quantifiers, and too many quantifiers
 *  - full-history scans run in a Web Worker with a hard timeout; a timed-out worker is terminated
 *  - the few live incoming logs per second are tested on the main thread with the vetted pattern only
 */
(function () {
  "use strict";

  /* ------------------------------------------------------------------ */
  /* Constants                                                            */
  /* ------------------------------------------------------------------ */

  const ROW_H = 22;              // keep in sync with --row-h in styles.css
  const OVERSCAN = 5;            // extra rows rendered above and below the viewport
  const MAX_POOL = 60;           // hard ceiling on .log-row nodes
  const INITIAL_LOGS = 50000;
  const STREAM_RATE = 25;        // logs per second
  const MAX_LOGS = 120000;       // memory ceiling
  const TRIM_TO = 100000;
  const SEARCH_DEBOUNCE = 120;   // ms
  const SCAN_TIMEOUT_MS = 400;   // worker regex scans are stopped after this long
  const REGEX_MAX_LEN = 80;
  const REGEX_MAX_QUANT = 6;
  const AT_BOTTOM_SLACK = ROW_H * 1.5;
  const FOLLOW_EASE = 0.22;      // fraction of the remaining gap closed per frame
  const RAIL_BUCKET = 200;       // logs per incident-rail bucket
  const RAIL_W = 14;             // CSS px
  const RAIL_ERR = "#f393b8";
  const RAIL_WARN = "#f3c396";
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ------------------------------------------------------------------ */
  /* DOM refs                                                             */
  /* ------------------------------------------------------------------ */

  const $ = (id) => document.getElementById(id);
  const scroller = $("scroller");
  const spacer = $("spacer");
  const rowsLayer = $("rows");
  const emptyState = $("emptyState");
  const rail = $("rail");
  const railCtx = rail.getContext("2d");
  const statTotal = $("statTotal");
  const statFiltered = $("statFiltered");
  const statDom = $("statDom");
  const pauseBtn = $("pauseBtn");
  const streamStatus = $("streamStatus");
  const searchInput = $("searchInput");
  const regexToggle = $("regexToggle");
  const matchCount = $("matchCount");
  const prevBtn = $("prevBtn");
  const nextBtn = $("nextBtn");
  const jumpBtn = $("jumpBtn");
  const jumpBadge = $("jumpBadge");
  const levelButtons = document.querySelectorAll(".chip[data-level]");
  const gen = window.LogGenerator;

  /* ------------------------------------------------------------------ */
  /* State                                                                */
  /* ------------------------------------------------------------------ */

  const state = {
    logs: [],
    filtered: [],
    matches: [],
    matchCursor: -1,
    levels: new Set(["INFO", "WARN", "ERROR", "DEBUG"]),

    query: "",
    useRegex: false,
    matchRe: null,         // non-global, for .test() on live logs
    hlRe: null,            // global, for highlight splitting
    regexError: null,      // { short, long } or null
    queryVersion: 0,       // bumped whenever highlight output changes
    hitSet: new Set(),

    scanning: false,
    scanReqId: 0,
    scanTimer: null,
    scanLogs: null,        // snapshot of logs sent to the worker
    worker: null,
    workerUrl: null,

    paused: false,
    pinned: true,
    newWhileUnpinned: 0,
    lastScrollTop: 0,
    followRaf: 0,

    railErr: [],           // ERROR count per bucket, over filtered
    railWarn: [],          // WARN count per bucket, over filtered
    railH: 0,

    pool: [],
    renderQueued: false,
  };

  /* ------------------------------------------------------------------ */
  /* Helpers                                                              */
  /* ------------------------------------------------------------------ */

  const bottomTop = () => state.filtered.length * ROW_H;
  const maxScroll = () => Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const atBottom = () =>
    scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < AT_BOTTOM_SLACK;

  const pad2 = (n) => String(n).padStart(2, "0");
  function fmtTime(ts) {
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.` +
      String(d.getMilliseconds()).padStart(3, "0");
  }

  // Binary search over an array sorted ascending by key(item).
  function lowerBound(arr, value, key) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (key(arr[mid]) < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const byId = (log) => log.id;
  const identity = (v) => v;

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  function computePoolSize() {
    const visible = Math.ceil(scroller.clientHeight / ROW_H);
    return Math.min(MAX_POOL, Math.max(1, visible + OVERSCAN * 2));
  }

  /* ------------------------------------------------------------------ */
  /* Regex vetting and worker scan                                        */
  /* ------------------------------------------------------------------ */

  // Returns null when the pattern is acceptable, or a human-readable reason.
  function vetPattern(src) {
    if (src.length > REGEX_MAX_LEN) return `Pattern too long (max ${REGEX_MAX_LEN} characters).`;
    if (/\\[1-9]|\\k</.test(src)) return "Backreferences are disabled because they can backtrack badly.";

    const bare = src.replace(/\(\?[:=!]/g, "("); // treat (?:…) and lookarounds as plain groups
    const quantifiers = (bare.match(/[*+?]|\{\d*,?\d*\}/g) || []).length;
    if (quantifiers > REGEX_MAX_QUANT) return `Too many quantifiers (max ${REGEX_MAX_QUANT}).`;

    // A quantified group whose body is itself quantified, e.g. (a+)+ or (.*)*, is the classic blow-up.
    const groupRe = /\(([^()]*)\)(?=[*+?{])/g;
    let m;
    while ((m = groupRe.exec(bare)) !== null) {
      if (/[*+?]|\{\d/.test(m[1])) return "Nested quantifiers are blocked (for example (a+)+).";
    }
    return null;
  }

  const WORKER_SRC = `
    self.onmessage = (e) => {
      const { reqId, source, messages } = e.data;
      try {
        const re = new RegExp(source, "i");
        const hits = [];
        for (let i = 0; i < messages.length; i++) {
          if (re.test(messages[i])) hits.push(i);
        }
        self.postMessage({ reqId, hits });
      } catch (err) {
        self.postMessage({ reqId, error: err.message });
      }
    };
  `;

  function getWorker() {
    if (state.worker) return state.worker;
    if (!window.Worker) return null;
    try {
      if (!state.workerUrl) {
        state.workerUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type: "text/javascript" }));
      }
      const w = new Worker(state.workerUrl);
      w.onmessage = onWorkerMessage;
      w.onerror = onWorkerError;
      state.worker = w;
      return w;
    } catch (err) {
      return null;
    }
  }

  function killWorker() {
    if (state.worker) {
      state.worker.terminate();
      state.worker = null;
    }
  }

  function cancelScan() {
    clearTimeout(state.scanTimer);
    state.scanTimer = null;
    state.scanReqId++;          // any reply for an older request is now stale
    state.scanning = false;
    state.scanLogs = null;
  }

  // Main-thread fallback. Used when workers are unavailable, or after a worker error.
  function scanMainThread() {
    const set = new Set();
    const re = state.matchRe;
    if (re) {
      for (const log of state.logs) {
        if (re.test(log.message)) set.add(log.id);
      }
    }
    state.hitSet = set;
    state.scanning = false;
    state.scanLogs = null;
  }

  function startScan(source) {
    const worker = getWorker();
    if (!worker) {
      scanMainThread();
      return;
    }
    const reqId = state.scanReqId;
    const scanLogs = state.logs.slice();   // snapshot, so trimming during the scan cannot misalign indices
    state.scanLogs = scanLogs;
    state.scanning = true;
    state.hitSet = new Set();
    worker.postMessage({ reqId, source, messages: scanLogs.map((l) => l.message) });
    state.scanTimer = setTimeout(() => onScanTimeout(reqId), SCAN_TIMEOUT_MS);
  }

  function onWorkerMessage(e) {
    const { reqId, hits, error } = e.data;
    if (reqId !== state.scanReqId || !state.scanning) return;   // stale reply
    clearTimeout(state.scanTimer);
    state.scanTimer = null;

    if (error) {
      state.matchRe = state.hlRe = null;
      state.regexError = { short: "Invalid regex", long: error };
      cancelScan();
      state.hitSet = new Set();
      finishSearchUI();
      return;
    }

    const scanLogs = state.scanLogs || [];
    const set = new Set();
    for (const i of hits) set.add(scanLogs[i].id);

    // Logs that arrived after the snapshot were not in the worker's data. Test them here.
    const lastId = scanLogs.length ? scanLogs[scanLogs.length - 1].id : 0;
    const re = state.matchRe;
    if (re) {
      for (let k = lowerBound(state.logs, lastId + 1, byId); k < state.logs.length; k++) {
        if (re.test(state.logs[k].message)) set.add(state.logs[k].id);
      }
    }

    state.hitSet = set;
    state.scanning = false;
    state.scanLogs = null;
    state.scanTimer = null;
    finishSearchUI();
  }

  function onWorkerError() {
    // The worker crashed. The pattern already passed vetting, so run it on the main thread.
    killWorker();
    if (!state.scanning) return;
    clearTimeout(state.scanTimer);
    scanMainThread();
    finishSearchUI();
  }

  function onScanTimeout(reqId) {
    if (reqId !== state.scanReqId || !state.scanning) return;
    killWorker();                // the main thread is free, and the runaway worker is stopped
    cancelScan();
    state.matchRe = state.hlRe = null;
    state.hitSet = new Set();
    state.regexError = {
      short: "Timed out",
      long: `Pattern ran longer than ${SCAN_TIMEOUT_MS} ms and was stopped. Simplify it.`,
    };
    finishSearchUI();
  }

  function finishSearchUI() {
    searchInput.classList.toggle("invalid", !!state.regexError);
    rebuildFiltered();
    updateMatchUI();
    scheduleRender();
  }

  /* ------------------------------------------------------------------ */
  /* Search commit                                                        */
  /* ------------------------------------------------------------------ */

  let searchTimer = null;

  function commitSearch() {
    searchTimer = null;
    state.query = searchInput.value;
    state.useRegex = regexToggle.checked;
    state.queryVersion++;
    cancelScan();
    state.matchRe = null;
    state.hlRe = null;
    state.regexError = null;
    state.hitSet = new Set();

    if (state.query) {
      const source = state.useRegex ? state.query : escapeRe(state.query);
      let error = null;

      if (state.useRegex) {
        const why = vetPattern(source);
        if (why) error = { short: "Blocked", long: why };
      }
      if (!error) {
        try {
          state.matchRe = new RegExp(source, "i");
          state.hlRe = new RegExp(source, "gi");
        } catch (err) {
          error = { short: "Invalid regex", long: err.message };
        }
      }

      if (error) {
        state.regexError = error;
      } else if (state.useRegex) {
        startScan(source);       // full-history scan, off the main thread, with a timeout
      } else {
        scanMainThread();        // literal search is cheap, so it runs synchronously
      }
    }

    finishSearchUI();
  }

  function commitNow() {
    if (searchTimer) clearTimeout(searchTimer);
    commitSearch();
  }

  function updateMatchUI() {
    const n = state.matches.length;
    if (state.regexError) {
      matchCount.textContent = state.regexError.short;
      matchCount.title = state.regexError.long;
      matchCount.classList.add("error");
    } else {
      matchCount.title = "";
      matchCount.classList.remove("error");
      if (state.scanning) {
        matchCount.textContent = "Scanning…";
      } else if (!state.query) {
        matchCount.textContent = "No search";
      } else if (!n) {
        matchCount.textContent = "0 matches";
      } else if (state.matchCursor >= 0) {
        matchCount.textContent = `${(state.matchCursor + 1).toLocaleString()} of ${n.toLocaleString()}`;
      } else {
        matchCount.textContent = `${n.toLocaleString()} matches`;
      }
    }
    const enabled = n > 0 && !state.regexError && !state.scanning;
    prevBtn.disabled = !enabled;
    nextBtn.disabled = !enabled;
  }

  /* ------------------------------------------------------------------ */
  /* DOM pool                                                             */
  /* ------------------------------------------------------------------ */

  function makeRow() {
    const row = document.createElement("div");
    row.className = "log-row";
    row._sig = "";
    row._cells = ["ts", "lvl", "svc", "msg"].map((cls) => {
      const span = document.createElement("span");
      span.className = cls;
      row.appendChild(span);
      return span;
    });
    return row;
  }

  function ensurePool(size) {
    const n = Math.min(MAX_POOL, Math.max(1, size));
    while (state.pool.length < n) {
      const row = makeRow();
      state.pool.push(row);
      rowsLayer.appendChild(row);
    }
    while (state.pool.length > n) {
      state.pool.pop().remove();
    }
  }

  // Writes text with textContent and text nodes only. No innerHTML, so log text cannot inject markup.
  function fillHighlighted(el, text) {
    const re = state.hlRe;
    el.textContent = "";
    re.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
      const mark = document.createElement("mark");
      mark.textContent = m[0];
      el.appendChild(mark);
      last = m.index + m[0].length;
    }
    if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
  }

  // Repaints a pooled row only when its content signature changes.
  function paint(row, log, pos, currentPos) {
    const sig = log ? log.id + "|" + state.queryVersion : "";
    if (row._sig !== sig) {
      row._sig = sig;
      const [ts, lvl, svc, msg] = row._cells;
      if (!log) {
        ts.textContent = "";
        lvl.textContent = "";
        lvl.className = "lvl";
        svc.textContent = "";
        msg.textContent = "";
      } else {
        ts.textContent = fmtTime(log.ts);
        lvl.textContent = log.level;
        lvl.className = "lvl lvl-" + log.level;
        svc.textContent = log.service;
        if (state.hlRe) fillHighlighted(msg, log.message);
        else msg.textContent = log.message;
      }
    }
    row.classList.toggle("is-current", !!log && pos === currentPos);
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                            */
  /* ------------------------------------------------------------------ */

  function scheduleRender() {
    if (state.renderQueued) return;
    state.renderQueued = true;
    requestAnimationFrame(render);
  }

  function render() {
    state.renderQueued = false;
    const total = state.filtered.length;
    const poolSize = state.pool.length;

    if (poolSize) {
      const first = Math.floor(scroller.scrollTop / ROW_H);
      let start = Math.max(0, first - OVERSCAN);
      start = Math.min(start, Math.max(0, total - poolSize));

      const currentPos = state.matchCursor >= 0 ? state.matches[state.matchCursor] : -1;
      for (let i = 0; i < poolSize; i++) {
        const pos = start + i;
        paint(state.pool[i], pos < total ? state.filtered[pos] : null, pos, currentPos);
      }
      rowsLayer.style.transform = `translate3d(0, ${start * ROW_H}px, 0)`;
    }

    emptyState.hidden = total > 0;
    updateStats();
    drawRail();
  }

  function updateStats() {
    statTotal.textContent = state.logs.length.toLocaleString();
    statFiltered.textContent = state.filtered.length.toLocaleString();
    statDom.textContent = document.querySelectorAll(".log-row").length;
  }

  function updateSpacer() {
    spacer.style.height = bottomTop() + "px";
  }

  /* ------------------------------------------------------------------ */
  /* Incident rail: error and warning density along the whole stream      */
  /* ------------------------------------------------------------------ */

  function sizeRail() {
    const h = scroller.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    rail.style.height = h + "px";
    rail.width = Math.round(RAIL_W * dpr);
    rail.height = Math.round(h * dpr);
    railCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    state.railH = h;
  }

  function drawRail() {
    const H = state.railH;
    if (!H) return;
    const ctx = railCtx;
    ctx.clearRect(0, 0, RAIL_W, H);

    const total = state.filtered.length;
    if (!total) return;

    const buckets = Math.ceil(total / RAIL_BUCKET);
    const span = buckets * RAIL_BUCKET;        // rail coordinate space covers whole buckets
    const bh = H / buckets;

    // Warnings first, errors on top, so a bucket with both shows as an error.
    ctx.fillStyle = RAIL_WARN;
    for (let b = 0; b < buckets; b++) {
      if (state.railWarn[b]) ctx.fillRect(3, b * bh, RAIL_W - 6, Math.max(1.5, bh));
    }
    ctx.fillStyle = RAIL_ERR;
    for (let b = 0; b < buckets; b++) {
      if (state.railErr[b]) ctx.fillRect(3, b * bh, RAIL_W - 6, Math.max(1.5, bh));
    }

    // Current viewport window.
    const y = (scroller.scrollTop / ROW_H) / span * H;
    const h = Math.max(6, (scroller.clientHeight / ROW_H) / span * H);
    ctx.fillStyle = "rgba(220, 205, 242, 0.35)";
    ctx.fillRect(0, y, RAIL_W, h);
    ctx.strokeStyle = "#dccdf2";
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, y + 0.5, RAIL_W - 1, h - 1);
  }

  function railClick(e) {
    const total = state.filtered.length;
    if (!total) return;
    const rect = rail.getBoundingClientRect();
    const buckets = Math.ceil(total / RAIL_BUCKET);
    const span = buckets * RAIL_BUCKET;
    const pos = ((e.clientY - rect.top) / rect.height) * span;
    scrollToTop(pos * ROW_H - scroller.clientHeight / 2);
  }

  /* ------------------------------------------------------------------ */
  /* Scroll control                                                       */
  /* ------------------------------------------------------------------ */

  function setPinned(value) {
    state.pinned = value;
    if (value) {
      state.newWhileUnpinned = 0;
    } else if (state.followRaf) {
      // The user took control, so any glide in progress stops immediately.
      cancelAnimationFrame(state.followRaf);
      state.followRaf = 0;
    }
    updateJump();
  }

  function updateJump() {
    const show = !state.pinned && state.filtered.length > 0;
    jumpBtn.hidden = !show;
    jumpBadge.textContent = state.newWhileUnpinned ? `· ${state.newWhileUnpinned} new` : "";
  }

  // Instant, programmatic scroll. Used for navigation, anchors, and resets.
  function setScroll(value) {
    scroller.scrollTop = value;
    state.lastScrollTop = scroller.scrollTop;
    scheduleRender();
  }

  function scrollToTop(top) {
    setScroll(Math.max(0, Math.min(top, maxScroll())));
    setPinned(atBottom());
  }

  // Smooth follow. One rAF loop that eases toward the bottom. Calls are idempotent,
  // so a burst of new logs shares one loop instead of queuing many smooth-scrolls.
  function startFollow() {
    if (!state.followRaf) state.followRaf = requestAnimationFrame(followStep);
  }

  function followStep() {
    state.followRaf = 0;
    if (!state.pinned) return;
    const target = maxScroll();
    const cur = scroller.scrollTop;
    const gap = target - cur;
    if (gap <= 0.5 || reduceMotion) {
      setScroll(target);
      return;
    }
    setScroll(gap < 2 ? target : cur + gap * FOLLOW_EASE);
    state.followRaf = requestAnimationFrame(followStep);
  }

  function topVisibleId() {
    const log = state.filtered[Math.floor(scroller.scrollTop / ROW_H)];
    return log ? log.id : null;
  }

  function restoreAnchor(id) {
    scrollToTop(lowerBound(state.filtered, id, byId) * ROW_H);
  }

  // Scroll listener. Auto-scroll only moves scrollTop down, so an upward move is the user.
  scroller.addEventListener("scroll", () => {
    const st = scroller.scrollTop;
    if (st < state.lastScrollTop - 1) setPinned(false);
    else if (atBottom()) setPinned(true);
    state.lastScrollTop = st;
    scheduleRender();
  }, { passive: true });

  // Immediate user-intent signals, so an in-flight glide never fights the user.
  scroller.addEventListener("wheel", (e) => {
    if (e.deltaY < 0) setPinned(false);
  }, { passive: true });

  let touchY = null;
  scroller.addEventListener("touchstart", (e) => {
    touchY = e.touches[0].clientY;
  }, { passive: true });
  scroller.addEventListener("touchmove", (e) => {
    const y = e.touches[0].clientY;
    if (touchY !== null && y > touchY + 2) setPinned(false);
    touchY = y;
  }, { passive: true });

  scroller.addEventListener("keydown", (e) => {
    if (["ArrowUp", "PageUp", "Home"].includes(e.key)) setPinned(false);
  });

  /* ------------------------------------------------------------------ */
  /* Data: rebuild, trim, append                                          */
  /* ------------------------------------------------------------------ */

  // One pass builds the filtered list, the search positions, and the rail buckets.
  function rebuildFiltered() {
    const levels = state.levels;
    const hits = state.hitSet;
    const hasSearch = state.matchRe !== null;
    const filtered = [];
    const matches = [];
    const errs = [];
    const warns = [];

    for (const log of state.logs) {
      if (!levels.has(log.level)) continue;
      const pos = filtered.length;
      filtered.push(log);
      if (hasSearch && hits.has(log.id)) matches.push(pos);
      if (log.level === "ERROR") {
        const b = Math.floor(pos / RAIL_BUCKET);
        errs[b] = (errs[b] || 0) + 1;
      } else if (log.level === "WARN") {
        const b = Math.floor(pos / RAIL_BUCKET);
        warns[b] = (warns[b] || 0) + 1;
      }
    }

    state.filtered = filtered;
    state.matches = matches;
    state.matchCursor = -1;
    state.railErr = errs;
    state.railWarn = warns;
  }

  function trimOldest() {
    const anchor = state.pinned ? null : topVisibleId();
    state.logs.splice(0, state.logs.length - TRIM_TO);
    const minId = state.logs[0].id;
    const kept = new Set();
    for (const id of state.hitSet) if (id >= minId) kept.add(id);
    state.hitSet = kept;
    rebuildFiltered();
    updateSpacer();
    if (anchor !== null) restoreAnchor(anchor);
  }

  function appendLogs(batch) {
    const logs = state.logs;
    const filtered = state.filtered;
    const levels = state.levels;
    const re = state.matchRe;
    const hits = state.hitSet;
    let added = 0;

    for (const log of batch) {
      logs.push(log);
      if (!levels.has(log.level)) continue;

      const pos = filtered.length;
      filtered.push(log);
      added++;

      if (re && re.test(log.message)) {
        hits.add(log.id);
        state.matches.push(pos);
      }
      if (log.level === "ERROR") {
        const b = Math.floor(pos / RAIL_BUCKET);
        state.railErr[b] = (state.railErr[b] || 0) + 1;
      } else if (log.level === "WARN") {
        const b = Math.floor(pos / RAIL_BUCKET);
        state.railWarn[b] = (state.railWarn[b] || 0) + 1;
      }
    }

    if (logs.length > MAX_LOGS) trimOldest();
    updateSpacer();

    if (state.pinned) {
      startFollow();                       // eased glide to the bottom, never a hard jump
    } else if (added) {
      state.newWhileUnpinned += added;     // the user is reading history, so count what they missed
      updateJump();
    }
    scheduleRender();
  }

  /* ------------------------------------------------------------------ */
  /* Streaming: rAF accumulator                                           */
  /* ------------------------------------------------------------------ */

  let lastFrame = 0;
  let accumulator = 0;

  function streamFrame(now) {
    requestAnimationFrame(streamFrame);
    if (!lastFrame) { lastFrame = now; return; }
    const dt = Math.min(now - lastFrame, 1000);   // a long background tab cannot dump a burst
    lastFrame = now;
    if (state.paused) return;

    accumulator += (dt * STREAM_RATE) / 1000;
    const count = Math.floor(accumulator);
    if (count <= 0) return;
    accumulator -= count;

    const batch = new Array(count);
    const t = Date.now();
    for (let i = 0; i < count; i++) batch[i] = gen.createLog(t);
    appendLogs(batch);
  }

  function togglePause() {
    state.paused = !state.paused;
    pauseBtn.textContent = state.paused ? "Resume stream" : "Pause stream";
    streamStatus.textContent = state.paused ? "Paused" : "Live · 25/s";
    streamStatus.className = "status " + (state.paused ? "paused" : "live");
  }

  /* ------------------------------------------------------------------ */
  /* Level filter                                                         */
  /* ------------------------------------------------------------------ */

  function onLevelToggle(button) {
    const level = button.dataset.level;
    if (state.levels.has(level)) state.levels.delete(level);
    else state.levels.add(level);
    button.setAttribute("aria-pressed", String(state.levels.has(level)));

    const anchor = state.pinned ? null : topVisibleId();
    rebuildFiltered();
    updateSpacer();
    if (anchor !== null) restoreAnchor(anchor);
    else scrollToTop(bottomTop());
    updateMatchUI();
    scheduleRender();
  }

  /* ------------------------------------------------------------------ */
  /* Match navigation                                                     */
  /* ------------------------------------------------------------------ */

  // state.matches holds positions inside state.filtered, so the target scrollTop is
  // m[idx] * ROW_H. The level filter is already applied to that array, so the jump is exact.
  function gotoMatch(dir) {
    const m = state.matches;
    const n = m.length;
    if (!n) return;

    let idx;
    if (state.matchCursor < 0) {
      const centre = Math.floor(scroller.scrollTop / ROW_H) + Math.floor(scroller.clientHeight / ROW_H / 2);
      const next = lowerBound(m, centre, identity);
      idx = dir > 0 ? next % n : (next - 1 + n) % n;
    } else {
      idx = (state.matchCursor + dir + n) % n;
    }
    state.matchCursor = idx;

    scrollToTop(m[idx] * ROW_H - (scroller.clientHeight - ROW_H) / 2);
    updateMatchUI();
    scheduleRender();
  }

  /* ------------------------------------------------------------------ */
  /* Wiring                                                               */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    pauseBtn.addEventListener("click", togglePause);

    levelButtons.forEach((btn) => {
      btn.addEventListener("click", () => onLevelToggle(btn));
    });

    searchInput.addEventListener("input", () => {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(commitSearch, SEARCH_DEBOUNCE);
    });

    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commitNow();
        gotoMatch(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape") {
        searchInput.value = "";
        commitNow();
      }
    });

    regexToggle.addEventListener("change", commitNow);

    prevBtn.addEventListener("click", () => gotoMatch(-1));
    nextBtn.addEventListener("click", () => gotoMatch(1));

    jumpBtn.addEventListener("click", () => {
      setPinned(true);
      startFollow();
    });

    rail.addEventListener("click", railClick);

    document.addEventListener("keydown", (e) => {
      if (e.key === "/" && document.activeElement !== searchInput &&
          !(e.target instanceof HTMLInputElement)) {
        e.preventDefault();
        searchInput.focus();
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      ensurePool(computePoolSize());
      sizeRail();
      if (state.pinned) scrollToTop(bottomTop());
      scheduleRender();
    });
    resizeObserver.observe(scroller);
  }

  /* ------------------------------------------------------------------ */
  /* Init                                                                 */
  /* ------------------------------------------------------------------ */

  function init() {
    const now = Date.now();
    state.logs = gen.createBatch(INITIAL_LOGS, now - INITIAL_LOGS * 350, 350);
    rebuildFiltered();
    updateSpacer();
    ensurePool(computePoolSize());
    sizeRail();
    bindEvents();
    scrollToTop(bottomTop());        // open at the newest log, like `tail -f`
    updateMatchUI();
    updateJump();
    scheduleRender();
    requestAnimationFrame(streamFrame);
  }

  init();
})();
