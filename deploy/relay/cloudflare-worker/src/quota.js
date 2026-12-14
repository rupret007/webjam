import { applyRehearsal, rehearsalRegistrable } from "./rehearsal.js";
/**
 * Shared Durable Object quota: daily counters plus per-IP rate.
 * Stored in one SQLite-backed DO so limits are not per Worker isolate.
 *
 * Caps sit well below the Workers/DO free plan (100k requests/day,
 * 13k GB-s, 100k row writes). Unreadable or missing counters fail closed.
 *
 * TURN and mailbox keep separate counters so a host wait cannot 429
 * credential minting. IPv6 is bucketed by /64 and /48. Per-minute rate
 * keys evict LRU at 256; known prefixes last the UTC day with no
 * eviction so a rotator cannot lock out a client already seen.
 *
 * Prefix and /24|/32 share records live in SQLite (one row each,
 * UTC-day expiry). Each request reads and writes those rows instead
 * of growing a single quota:${scope} blob. An IPv6 /32 adding ~32
 * /48s a minute therefore cannot push the Durable Object over the
 * value-size or CPU limit and 503 every user. There is no fixed
 * network table: a new /24 or /32 is still served after hundreds of
 * other nets.
 *
 * Unreadable quota counters fail closed: a thrown storage get must
 * not reset the day and overwrite the real counters.
 *
 * There is no global new-prefix cap. New prefixes are capped per IPv4
 * /24 and per IPv6 /32. Each prefix has a daily share of 200. Each
 * /24 or /32 has a daily share of 2000, so one net cannot drain the
 * 10k global cap. About 50 prefixes in different nets can still use
 * the full 10k (50 x 200). Rate-only charges (failed upgrades) may
 * record a prefix for the new-bucket check, but inserts are capped
 * per UTC day (~2k) and already-known prefixes are not rewritten.
 * Each rate-only allow still rewrites ipBuckets and counts as one
 * daily row write so rotating failed upgrades cannot persist
 * unboundedly. Daily allows also count the prefix upsert, net
 * upsert, KV put, and UTC-day DELETE toward dailyRowWrites.
 *
 * Every Durable Object storage write or delete is planned as a row
 * count, admitted against the global and per-prefix/net shares, and
 * only then executed. Rate-only persists spend the same prefix/net
 * write shares as mailbox ops. Prefix inserts and expiry deletes
 * charge the real row count, not a table. Expiry is bounded per
 * request so a day rollover cannot drain the global write budget.
 */

export const DEFAULT_DAILY_REQUESTS = 10_000;
export const DEFAULT_WEB_DAILY_REQUESTS = 3_000;
export const DEFAULT_DAILY_ROW_WRITES = 10_000;
export const DEFAULT_DAILY_GB_S = 1_000;
export const ESTIMATED_GB_S_PER_REQUEST = 0.01;
export const DEFAULT_RATE_LIMIT = 10;
export const DEFAULT_MAILBOX_RATE_LIMIT = 30;
export const DEFAULT_NEW_BUCKETS_PER_MINUTE = 32;
export const DEFAULT_PREFIX_DAILY_REQUESTS = 200;
export const DEFAULT_PREFIX_DAILY_ROW_WRITES = 200;
export const DEFAULT_PREFIX_DAILY_GB_S = 20;
export const DEFAULT_NET_DAILY_REQUESTS = 2_000;
export const DEFAULT_NET_DAILY_ROW_WRITES = 2_000;
export const DEFAULT_NET_DAILY_GB_S = 200;
export const DEFAULT_RATE_PREFIX_DAILY = 2_000;
export const RATE_WINDOW_MS = 60_000;
export const MAX_IP_BUCKETS = 256;
export const MAX_QUOTA_VALUE_BYTES = 96 * 1024;
export const MAX_EXPIRE_ROWS_PER_REQUEST = 32;

export const PREFIX_SCHEMA_SQL =
  "CREATE TABLE IF NOT EXISTS known_prefixes (scope TEXT NOT NULL, prefix TEXT NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, requests REAL NOT NULL DEFAULT 0, row_writes INTEGER NOT NULL DEFAULT 0, gb_s REAL NOT NULL DEFAULT 0, PRIMARY KEY (scope, prefix))";
export const SELECT_PREFIX_SQL =
  "SELECT at, requests, row_writes, gb_s FROM known_prefixes WHERE scope = ? AND prefix = ? AND day = ?";
export const UPSERT_PREFIX_SQL =
  "INSERT OR REPLACE INTO known_prefixes (scope, prefix, day, at, requests, row_writes, gb_s) VALUES (?, ?, ?, ?, ?, ?, ?)";
export const COUNT_EXPIRED_PREFIX_SQL =
  "SELECT COUNT(*) AS n FROM known_prefixes WHERE scope = ? AND day != ?";
export const EXPIRE_PREFIX_SQL =
  "DELETE FROM known_prefixes WHERE rowid IN (SELECT rowid FROM known_prefixes WHERE scope = ? AND day != ? LIMIT ?)";
export const NET_SCHEMA_SQL =
  "CREATE TABLE IF NOT EXISTS net_shares (scope TEXT NOT NULL, net TEXT NOT NULL, day TEXT NOT NULL, requests REAL NOT NULL DEFAULT 0, row_writes INTEGER NOT NULL DEFAULT 0, gb_s REAL NOT NULL DEFAULT 0, PRIMARY KEY (scope, net))";
export const SELECT_NET_SQL =
  "SELECT requests, row_writes, gb_s FROM net_shares WHERE scope = ? AND net = ? AND day = ?";
export const UPSERT_NET_SQL =
  "INSERT OR REPLACE INTO net_shares (scope, net, day, requests, row_writes, gb_s) VALUES (?, ?, ?, ?, ?, ?)";
export const COUNT_EXPIRED_NET_SQL =
  "SELECT COUNT(*) AS n FROM net_shares WHERE scope = ? AND day != ?";
export const EXPIRE_NET_SQL =
  "DELETE FROM net_shares WHERE rowid IN (SELECT rowid FROM net_shares WHERE scope = ? AND day != ? LIMIT ?)";

export function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function quotaLimits(env = {}, scope = "mailbox") {
  const rateFallback =
    scope === "turn" ? DEFAULT_RATE_LIMIT : DEFAULT_MAILBOX_RATE_LIMIT;
  const rateVar =
    scope === "turn" ? "TURN_RATE_LIMIT_PER_MINUTE" : "MAILBOX_RATE_LIMIT_PER_MINUTE";
  const dailyRequests = scope === "web"
    ? Math.min(positiveInt(env.WEB_DAILY_REQUESTS, DEFAULT_WEB_DAILY_REQUESTS), DEFAULT_WEB_DAILY_REQUESTS)
    : positiveInt(env.MAILBOX_DAILY_REQUESTS, DEFAULT_DAILY_REQUESTS);
  const dailyRowWrites = positiveInt(
    env.MAILBOX_DAILY_ROW_WRITES,
    DEFAULT_DAILY_ROW_WRITES,
  );
  const dailyGbS = positiveInt(env.MAILBOX_DAILY_GB_S, DEFAULT_DAILY_GB_S);
  return {
    dailyRequests,
    dailyRowWrites,
    dailyGbS,
    perMinute: positiveInt(env[rateVar], rateFallback),
    newBucketsPerMinute: positiveInt(
      env.MAILBOX_NEW_BUCKETS_PER_MINUTE,
      DEFAULT_NEW_BUCKETS_PER_MINUTE,
    ),
    prefixDailyRequests: atMost(
      positiveInt(env.MAILBOX_PREFIX_DAILY_REQUESTS, DEFAULT_PREFIX_DAILY_REQUESTS),
      dailyRequests,
    ),
    prefixDailyRowWrites: atMost(
      positiveInt(env.MAILBOX_PREFIX_DAILY_ROW_WRITES, DEFAULT_PREFIX_DAILY_ROW_WRITES),
      dailyRowWrites,
    ),
    prefixDailyGbS: atMost(
      positiveInt(env.MAILBOX_PREFIX_DAILY_GB_S, DEFAULT_PREFIX_DAILY_GB_S),
      dailyGbS,
    ),
    netDailyRequests: atMost(
      positiveInt(env.MAILBOX_NET_DAILY_REQUESTS, DEFAULT_NET_DAILY_REQUESTS),
      dailyRequests,
    ),
    netDailyRowWrites: atMost(
      positiveInt(env.MAILBOX_NET_DAILY_ROW_WRITES, DEFAULT_NET_DAILY_ROW_WRITES),
      dailyRowWrites,
    ),
    netDailyGbS: atMost(
      positiveInt(env.MAILBOX_NET_DAILY_GB_S, DEFAULT_NET_DAILY_GB_S),
      dailyGbS,
    ),
    ratePrefixDaily: atMost(
      positiveInt(env.MAILBOX_RATE_PREFIX_DAILY, DEFAULT_RATE_PREFIX_DAILY),
      dailyRequests,
    ),
  };
}

function atMost(value, ceiling) {
  return value > ceiling ? ceiling : value;
}

function positiveInt(raw, fallback) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function emptyQuotaState() {
  return {
    day: "",
    requests: 0,
    rowWrites: 0,
    gbS: 0,
    ipBuckets: {},
    newBuckets: {},
    knownPrefixes: {},
    netShares: {},
    ratePrefixWrites: 0,
  };
}

export function compactQuotaState(state) {
  return {
    ...(state.rehearsals ? { rehearsals: state.rehearsals } : {}),
    day: state.day,
    requests: state.requests,
    rowWrites: state.rowWrites,
    gbS: state.gbS,
    ipBuckets: state.ipBuckets,
    newBuckets: state.newBuckets,
    ratePrefixWrites: state.ratePrefixWrites,
  };
}

export function quotaScope(path) {
  return String(path || "").startsWith("/mailbox") ? "mailbox" : "turn";
}

export function rateKey(ip) {
  const value = String(ip || "").trim().toLowerCase();
  if (!value) {
    return "";
  }
  const mapped = value.match(/^(?:[:a-f0-9]*:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) {
    return mapped[1];
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) {
    return value;
  }
  if (value.includes(":")) {
    return `${ipv6Groups(value).slice(0, 4).join(":")}::/64`;
  }
  return value;
}

export function prefix48(ip) {
  const key = rateKey(ip);
  if (!key.includes("/64")) {
    return key;
  }
  return `${ipv6Groups(ip).slice(0, 3).join(":")}::/48`;
}

export function prefixNet(ip) {
  const key = rateKey(ip);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(key)) {
    const parts = key.split(".");
    return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  if (key.includes("/64") || String(ip || "").includes(":")) {
    return `${ipv6Groups(ip).slice(0, 2).join(":")}::/32`;
  }
  return key;
}

function ipv6Groups(ip) {
  const bare = String(ip || "").split("%")[0];
  const [left, right = ""] = bare.split("::");
  const leftParts = left ? left.split(":").filter(Boolean) : [];
  const rightParts = right
    ? right.split(":").filter((part) => part && !part.includes("."))
    : [];
  const missing = Math.max(0, 8 - leftParts.length - rightParts.length);
  const filled = [...leftParts, ...Array.from({ length: missing }, () => "0"), ...rightParts];
  while (filled.length < 8) {
    filled.push("0");
  }
  return filled.slice(0, 8).map((part) => {
    const hex = String(part || "0").replace(/^0+/, "");
    return hex || "0";
  });
}

function defaultQuotaOperations(charge, rowWrites) {
  if (charge === "rate") {
    return [{ kind: "kv", rows: 1, shares: "all" }];
  }
  const writes = Number.isFinite(rowWrites) && rowWrites > 0 ? rowWrites : 0;
  return writes > 0 ? [{ kind: "mailbox", rows: writes, shares: "all" }] : [];
}

function operationRows(operations) {
  let globalRows = 0;
  let shareRows = 0;
  if (!Array.isArray(operations)) {
    return { globalRows, shareRows };
  }
  for (const op of operations) {
    const n = Number(op && op.rows);
    if (!Number.isFinite(n) || n <= 0) {
      continue;
    }
    globalRows += n;
    if (op.shares !== "global") {
      shareRows += n;
    }
  }
  return { globalRows, shareRows };
}

export function planQuotaOperations({
  charge,
  mailboxWrites = 0,
  isNew = false,
  expiredPrefixCount = 0,
  expiredNetCount = 0,
  remainingGlobalWrites = Number.POSITIVE_INFINITY,
  remainingPrefixWrites = Number.POSITIVE_INFINITY,
  remainingNetWrites = Number.POSITIVE_INFINITY,
  hostSigned = false,
}) {
  const ops = [];
  if (hostSigned) {
    // Verified room host: global counters only. No prefix/net rows are written.
    if (charge !== "rate" && mailboxWrites > 0) {
      ops.push({ kind: "mailbox", rows: mailboxWrites, shares: "all" });
    }
    ops.push({ kind: "kv", rows: 1, shares: "global" });
    return ops;
  }
  const rateOnly = charge === "rate";
  if (rateOnly) {
    ops.push({ kind: "kv", rows: 1, shares: "all" });
    ops.push({ kind: "prefix", rows: 1, shares: "all" });
    ops.push({ kind: "net", rows: 1, shares: "all" });
  } else {
    if (mailboxWrites > 0) {
      ops.push({ kind: "mailbox", rows: mailboxWrites, shares: "all" });
    }
    ops.push({ kind: "kv", rows: 1, shares: "global" });
    ops.push({ kind: "prefix", rows: 1, shares: "global" });
    ops.push({ kind: "net", rows: 1, shares: "global" });
  }
  const persist = operationRows(ops);
  let expireBudget = Math.min(
    MAX_EXPIRE_ROWS_PER_REQUEST,
    Math.max(0, expiredPrefixCount) + Math.max(0, expiredNetCount),
    Math.max(0, remainingGlobalWrites - persist.globalRows),
  );
  if (rateOnly) {
    expireBudget = Math.min(
      expireBudget,
      Math.max(0, remainingPrefixWrites - persist.shareRows),
      Math.max(0, remainingNetWrites - persist.shareRows),
    );
  }
  const expirePrefix = Math.min(Math.max(0, expiredPrefixCount), expireBudget);
  const expireNet = Math.min(Math.max(0, expiredNetCount), expireBudget - expirePrefix);
  if (expirePrefix > 0) {
    ops.push({ kind: "expirePrefix", rows: expirePrefix, shares: "global" });
  }
  if (expireNet > 0) {
    ops.push({ kind: "expireNet", rows: expireNet, shares: "global" });
  }
  return ops;
}

// Read-only form of applyQuota's first (per-minute) check. Writes nothing.
export function rateAllows(state, { ip, nowMs, limits }) {
  const key = rateKey(ip);
  if (!key) return false;
  if (state == null || typeof state !== "object" || state.day !== utcDayKey(nowMs)) return true;
  const window = Math.floor(nowMs / RATE_WINDOW_MS);
  const prefix = prefix48(ip);
  const keys = prefix === key ? [key] : [key, prefix];
  return keys.every((k) => (Number(state.ipBuckets?.[`${k}:${window}`]) || 0) + 1 <= limits.perMinute);
}

export function applyQuota(state, { ip, nowMs, rowWrites = 0, limits, charge = "all", operations, hostSigned = false }) {
  if (state == null || typeof state !== "object") {
    return { allow: false, status: 503, code: "unreadable" };
  }
  if (!Number.isFinite(nowMs) || nowMs < 0 || limits == null) {
    return { allow: false, status: 503, code: "unreadable" };
  }
  const countRate = charge !== "daily";
  const countDaily = charge !== "rate";
  const day = utcDayKey(nowMs);
  if (state.day !== day) {
    state.day = day;
    state.requests = 0;
    state.rowWrites = 0;
    state.gbS = 0;
    state.ipBuckets = {};
    state.newBuckets = {};
    state.knownPrefixes = {};
    state.netShares = {};
    state.ratePrefixWrites = 0;
  }
  const key = rateKey(ip);
  if (!key) {
    return { allow: false, status: 429, code: "rate" };
  }
  const prefix = prefix48(ip);
  const net = prefixNet(ip);
  const window = Math.floor(nowMs / RATE_WINDOW_MS);
  pruneIpBuckets(state, window);
  pruneNewBuckets(state, window);
  if (state.knownPrefixes == null || typeof state.knownPrefixes !== "object") {
    state.knownPrefixes = {};
  }
  if (state.netShares == null || typeof state.netShares !== "object") {
    state.netShares = {};
  }
  const keys = prefix === key ? [key] : [key, prefix];
  if (countRate) {
    for (const nextKey of keys) {
      const ipKey = `${nextKey}:${window}`;
      const nextIp = (Number(state.ipBuckets[ipKey]) || 0) + 1;
      if (nextIp > limits.perMinute) {
        return { allow: false, status: 429, code: "rate" };
      }
    }
  }
  const isNew = !hostSigned && !(prefix in state.knownPrefixes);
  const netKey = `${net}:${window}`;
  if (countRate && isNew) {
    const born = Number(state.newBuckets[netKey]) || 0;
    if (born >= limits.newBucketsPerMinute) {
      return { allow: false, status: 429, code: "rate" };
    }
  }
  const ops = Array.isArray(operations)
    ? operations
    : defaultQuotaOperations(charge, rowWrites);
  const charged = operationRows(ops);
  let nextRequests = Number(state.requests) || 0;
  let nextWrites = (Number(state.rowWrites) || 0) + charged.globalRows;
  let nextGbS = Number(state.gbS) || 0;
  const prior = state.knownPrefixes[prefix];
  let prefixRequests = Number(prior && prior.requests) || 0;
  let prefixWrites = (Number(prior && prior.rowWrites) || 0) + charged.shareRows;
  let prefixGbS = Number(prior && prior.gbS) || 0;
  const netPrior = state.netShares[net];
  let netRequests = Number(netPrior && netPrior.requests) || 0;
  let netWrites = (Number(netPrior && netPrior.rowWrites) || 0) + charged.shareRows;
  let netGbS = Number(netPrior && netPrior.gbS) || 0;
  if (countDaily) {
    nextRequests += 1;
    nextGbS += ESTIMATED_GB_S_PER_REQUEST;
    prefixRequests += 1;
    prefixGbS += ESTIMATED_GB_S_PER_REQUEST;
    netRequests += 1;
    netGbS += ESTIMATED_GB_S_PER_REQUEST;
  }
  const rateOnly = countRate && !countDaily;
  // A verified host skips every per-prefix/net cap, counter and row write.
  const shared = !hostSigned;
  const ratePrefixDaily = limits.ratePrefixDaily ?? DEFAULT_RATE_PREFIX_DAILY;
  let nextRatePrefixWrites = Number(state.ratePrefixWrites) || 0;
  if (rateOnly && isNew) {
    nextRatePrefixWrites += 1;
    if (nextRatePrefixWrites > ratePrefixDaily) {
      return { allow: false, status: 429, code: "cap" };
    }
  }
  if (
    (countDaily &&
      (nextRequests > limits.dailyRequests ||
        nextGbS > limits.dailyGbS ||
        (shared &&
          (prefixRequests > (limits.prefixDailyRequests ?? DEFAULT_PREFIX_DAILY_REQUESTS) ||
            prefixGbS > (limits.prefixDailyGbS ?? DEFAULT_PREFIX_DAILY_GB_S) ||
            netRequests > (limits.netDailyRequests ?? DEFAULT_NET_DAILY_REQUESTS) ||
            netGbS > (limits.netDailyGbS ?? DEFAULT_NET_DAILY_GB_S))))) ||
    nextWrites > limits.dailyRowWrites ||
    (shared &&
      (prefixWrites > (limits.prefixDailyRowWrites ?? DEFAULT_PREFIX_DAILY_ROW_WRITES) ||
        netWrites > (limits.netDailyRowWrites ?? DEFAULT_NET_DAILY_ROW_WRITES)))
  ) {
    return { allow: false, status: 429, code: "cap" };
  }
  if (countRate && isNew) {
    state.newBuckets[netKey] = (Number(state.newBuckets[netKey]) || 0) + 1;
  }
  if (countRate) {
    for (const nextKey of keys) {
      const ipKey = `${nextKey}:${window}`;
      const nextIp = (Number(state.ipBuckets[ipKey]) || 0) + 1;
      rememberIpBucket(state.ipBuckets, ipKey, nextIp);
    }
  }
  if (countDaily || charged.shareRows > 0 || charged.globalRows > 0) {
    state.rowWrites = nextWrites;
  }
  if (countDaily && hostSigned) {
    state.requests = nextRequests;
    state.gbS = nextGbS;
  } else if (countDaily) {
    const record = touchKnownPrefix(state.knownPrefixes, prefix, nowMs);
    state.requests = nextRequests;
    state.gbS = nextGbS;
    record.requests = prefixRequests;
    record.rowWrites = prefixWrites;
    record.gbS = prefixGbS;
    const share =
      netPrior != null && typeof netPrior === "object"
        ? netPrior
        : { requests: 0, rowWrites: 0, gbS: 0 };
    share.requests = netRequests;
    share.rowWrites = netWrites;
    share.gbS = netGbS;
    state.netShares[net] = share;
  } else if (rateOnly && !hostSigned) {
    if (isNew) {
      const record = touchKnownPrefix(state.knownPrefixes, prefix, nowMs);
      record.rowWrites = prefixWrites;
      state.ratePrefixWrites = nextRatePrefixWrites;
    } else if (prior != null && typeof prior === "object") {
      prior.rowWrites = prefixWrites;
    }
    if (charged.shareRows > 0) {
      const share =
        netPrior != null && typeof netPrior === "object"
          ? netPrior
          : { requests: 0, rowWrites: 0, gbS: 0 };
      share.rowWrites = netWrites;
      state.netShares[net] = share;
    }
  }
  return {
    allow: true,
    status: 200,
    code: "ok",
    prefixWritten: shared && (countDaily || (rateOnly && isNew)),
    netWritten: shared && countDaily,
    chargedWrites: charged.globalRows,
  };
}

function pruneIpBuckets(state, window) {
  const buckets =
    state.ipBuckets != null && typeof state.ipBuckets === "object"
      ? state.ipBuckets
      : {};
  state.ipBuckets = buckets;
  const suffix = `:${window}`;
  for (const key of Object.keys(buckets)) {
    if (!key.endsWith(suffix)) {
      delete buckets[key];
    }
  }
}

function pruneNewBuckets(state, window) {
  const born =
    state.newBuckets != null && typeof state.newBuckets === "object"
      ? state.newBuckets
      : {};
  state.newBuckets = born;
  const suffix = `:${window}`;
  for (const key of Object.keys(born)) {
    if (!key.endsWith(suffix)) {
      delete born[key];
    }
  }
}

function touchKnownPrefix(known, prefix, nowMs) {
  const prior = known[prefix];
  const record =
    prior != null && typeof prior === "object"
      ? prior
      : { at: nowMs, requests: 0, rowWrites: 0, gbS: 0 };
  record.at = nowMs;
  known[prefix] = record;
  return record;
}

function rememberIpBucket(buckets, ipKey, count) {
  if (ipKey in buckets) {
    delete buckets[ipKey];
  } else {
    while (Object.keys(buckets).length >= MAX_IP_BUCKETS) {
      delete buckets[Object.keys(buckets)[0]];
    }
  }
  buckets[ipKey] = count;
}

function quotaSql(storage) {
  return storage != null && storage.sql != null && typeof storage.sql.exec === "function"
    ? storage.sql
    : null;
}

function ensureQuotaTables(sql) {
  sql.exec(PREFIX_SCHEMA_SQL);
  sql.exec(NET_SCHEMA_SQL);
}

function readPrefixRow(sql, scope, prefix, day) {
  for (const row of sql.exec(SELECT_PREFIX_SQL, scope, prefix, day)) {
    return {
      at: Number(row.at) || 0,
      requests: Number(row.requests) || 0,
      rowWrites: Number(row.row_writes) || 0,
      gbS: Number(row.gb_s) || 0,
    };
  }
  return null;
}

function writePrefixRow(sql, scope, prefix, day, record) {
  sql.exec(
    UPSERT_PREFIX_SQL,
    scope,
    prefix,
    day,
    Number(record.at) || 0,
    Number(record.requests) || 0,
    Number(record.rowWrites) || 0,
    Number(record.gbS) || 0,
  );
}

function countExpiredRows(sql, query, scope, day) {
  for (const row of sql.exec(query, scope, day)) {
    return Number(row.n) || 0;
  }
  return 0;
}

function expirePrefixRows(sql, scope, day, limit) {
  const n = Number(limit) || 0;
  if (n <= 0) {
    return;
  }
  sql.exec(EXPIRE_PREFIX_SQL, scope, day, n);
}

function readNetRow(sql, scope, net, day) {
  for (const row of sql.exec(SELECT_NET_SQL, scope, net, day)) {
    return {
      requests: Number(row.requests) || 0,
      rowWrites: Number(row.row_writes) || 0,
      gbS: Number(row.gb_s) || 0,
    };
  }
  return null;
}

function writeNetRow(sql, scope, net, day, record) {
  sql.exec(
    UPSERT_NET_SQL,
    scope,
    net,
    day,
    Number(record.requests) || 0,
    Number(record.rowWrites) || 0,
    Number(record.gbS) || 0,
  );
}

function expireNetRows(sql, scope, day, limit) {
  const n = Number(limit) || 0;
  if (n <= 0) {
    return;
  }
  sql.exec(EXPIRE_NET_SQL, scope, day, n);
}

function remainingWrites(used, limit) {
  const left = (Number(limit) || 0) - (Number(used) || 0);
  return left > 0 ? left : 0;
}

export function quotaResponse(status, code, nowMs) {
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  // These counters reset at UTC midnight. A hint never changes admission or
  // promises that another independent budget will have room after the reset.
  if (status === 429 && code === "cap" && Number.isFinite(nowMs) && nowMs >= 0) {
    headers["Retry-After"] = String(86400 - Math.floor(nowMs / 1000) % 86400);
  }
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers,
  });
}

export class MailboxQuota {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    if (env != null && typeof env === "object") {
      globalThis.WEBJAM_QUOTA_ENV = env;
    }
  }

  async fetch(request) {
    try {
      const sql = quotaSql(this.ctx.storage);
      if (sql == null) {
        return quotaResponse(503, "unavailable");
      }
      const nowMs = Number(request.headers.get("X-WebJam-Now") ?? Date.now());
      const ip = String(request.headers.get("CF-Connecting-IP") ?? "").trim();
      const writes = Number(request.headers.get("X-WebJam-Row-Writes") ?? 0);
      const chargeRaw = String(request.headers.get("X-WebJam-Quota-Charge") ?? "all");
      const charge =
        chargeRaw === "rate" || chargeRaw === "daily" ? chargeRaw : "all";
      const requestedScope = request.headers.get("X-WebJam-Quota-Scope");
      const scope = requestedScope === "turn" || requestedScope === "web"
        ? requestedScope : "mailbox";
      const storageKey = `quota:${scope}`;
      const stored = await this.ctx.storage.get(storageKey);
      let state;
      if (stored === undefined) {
        state = emptyQuotaState();
      } else if (stored != null && typeof stored === "object") {
        state = { ...stored };
      } else {
        return quotaResponse(503, "unreadable");
      }
      if (chargeRaw === "peek") {
        const limits = quotaLimits(this.env ?? globalThis.WEBJAM_QUOTA_ENV ?? {}, scope);
        return rateAllows(state, { ip, nowMs, limits })
          ? quotaResponse(200, "ok")
          : quotaResponse(429, "rate", nowMs);
      }
      delete state.knownPrefixes;
      delete state.netShares;
      state.knownPrefixes = {};
      state.netShares = {};
      const env = this.env ?? globalThis.WEBJAM_QUOTA_ENV ?? {};
      const limits = quotaLimits(env, scope);
      const day = utcDayKey(nowMs);
      const prefix = prefix48(ip);
      const net = prefixNet(ip);
      // CREATE TABLE IF NOT EXISTS is DDL, not a metered row write after
      // the first request of a new Durable Object.
      ensureQuotaTables(sql);
      const prefixRow = prefix ? readPrefixRow(sql, scope, prefix, day) : null;
      if (prefixRow) {
        state.knownPrefixes[prefix] = prefixRow;
      }
      const netRow = net ? readNetRow(sql, scope, net, day) : null;
      if (netRow) {
        state.netShares[net] = netRow;
      }
      const reset = Boolean(state.day) && state.day !== day;
      const remainingGlobalWrites = reset
        ? limits.dailyRowWrites
        : remainingWrites(state.rowWrites, limits.dailyRowWrites);
      const remainingPrefixWrites = remainingWrites(
        prefixRow && prefixRow.rowWrites,
        limits.prefixDailyRowWrites,
      );
      const remainingNetWrites = remainingWrites(
        netRow && netRow.rowWrites,
        limits.netDailyRowWrites,
      );
      // A registration is host-signed only while its digest is still unspent,
      // so a replayed proof gets neither the seat nor the cap exemption.
      const registering = request.headers.get("X-Rehearsal-Register") === "1";
      const hostSigned = request.headers.get("X-WebJam-Host-Signed") === "1" &&
        (!registering || (scope === "web" && rehearsalRegistrable(state, request, nowMs)));
      const mailboxWrites = charge === "rate" ? 0 : writes;
      const operations = planQuotaOperations({
        charge,
        mailboxWrites,
        isNew: !prefixRow,
        expiredPrefixCount: countExpiredRows(sql, COUNT_EXPIRED_PREFIX_SQL, scope, day),
        expiredNetCount: countExpiredRows(sql, COUNT_EXPIRED_NET_SQL, scope, day),
        remainingGlobalWrites,
        remainingPrefixWrites,
        remainingNetWrites,
        hostSigned,
      });
      const decision = applyQuota(state, {
        ip,
        nowMs,
        rowWrites: mailboxWrites,
        limits,
        charge,
        operations,
        hostSigned,
      });
      let rehearsal = "";
      if (decision.allow) {
        if (scope === "web") {
          rehearsal = applyRehearsal(state, charge === "daily" ? request : { headers: new Headers() }, nowMs);
        }
        const persisted = compactQuotaState(state);
        const encoded = JSON.stringify(persisted);
        if (encoded.length > MAX_QUOTA_VALUE_BYTES) {
          return quotaResponse(429, "cap", nowMs);
        }
        for (const op of operations) {
          if (op.kind === "expirePrefix") {
            expirePrefixRows(sql, scope, state.day, op.rows);
          } else if (op.kind === "expireNet") {
            expireNetRows(sql, scope, state.day, op.rows);
          } else if (op.kind === "prefix") {
            const record = state.knownPrefixes[prefix];
            if (record) {
              writePrefixRow(sql, scope, prefix, state.day, record);
            }
          } else if (op.kind === "net") {
            const share = state.netShares[net];
            if (share) {
              writeNetRow(sql, scope, net, state.day, share);
            }
          }
        }
        await this.ctx.storage.put(storageKey, persisted);
      }
      const result = quotaResponse(decision.status, decision.code, nowMs);
      if (rehearsal) result.headers.set("X-Rehearsal-Result", rehearsal);
      return result;
    } catch {
      return quotaResponse(503, "unavailable");
    }
  }
}
