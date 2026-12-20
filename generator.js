/* generator.js
 * Synthetic log source for LogStream 50K.
 * Exposes window.LogGenerator.createLog(ts) and createBatch(count, startTs, stepMs).
 * Every log is a plain object: { id, ts, level, service, message }.
 * Ids are strictly ascending, which the viewer relies on for binary search.
 */
(function (global) {
  "use strict";

  const SERVICES = [
    "gateway", "auth-api", "payments", "inventory",
    "search", "notifier", "worker-03", "edge-cache",
  ];

  // Weighted: INFO is most common, ERROR is rare.
  const LEVEL_POOL = ["INFO", "INFO", "INFO", "INFO", "DEBUG", "DEBUG", "WARN", "ERROR"];

  const TEMPLATES = {
    INFO: [
      "GET /api/v2/products/{id} 200 in {ms}ms",
      "POST /api/v2/orders 201 in {ms}ms",
      "cache hit key=user:{id}",
      "session refreshed user={id}",
      "batch job-{n} finished in {ms}ms",
    ],
    DEBUG: [
      "pool stats idle={n} active={m}",
      "route resolved /orders/{id} -> handler#{n}",
      "minor gc freed={n}kb",
    ],
    WARN: [
      "slow query {ms}ms table=orders",
      "retry {n}/5 upstream=payments-gw",
      "rate limit at 90% tenant={id}",
    ],
    ERROR: [
      "timeout after {ms}ms calling inventory-svc",
      "TypeError at checkout.ts:{n} (user={id})",
      "503 from search shard={n}",
    ],
  };

  let seq = 0;

  const rand = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  function fill(template) {
    return template.replace(/\{(id|ms|n|m)\}/g, (_, key) => {
      if (key === "id") return rand(1000, 9999);
      if (key === "ms") return rand(3, 1800);
      if (key === "n") return rand(1, 99);
      return rand(0, 64);
    });
  }

  function createLog(ts) {
    const level = pick(LEVEL_POOL);
    return {
      id: ++seq,
      ts,
      level,
      service: pick(SERVICES),
      message: fill(pick(TEMPLATES[level])),
    };
  }

  function createBatch(count, startTs, stepMs) {
    const out = new Array(count);
    const jitter = Math.max(0, stepMs - 1);
    for (let i = 0; i < count; i++) {
      out[i] = createLog(startTs + i * stepMs + rand(0, jitter));
    }
    return out;
  }

  global.LogGenerator = { createLog, createBatch, SERVICES };
})(window);
