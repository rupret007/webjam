import { hostMailboxSigned, rehearsalAction } from "./rehearsal.js";
/**
 * Tiny Cloudflare Worker: mint short-lived TURN iceServers.
 * TURN_KEY_ID and TURN_KEY_API_TOKEN stay in Worker secrets. They never
 * ship in the WebJam client.
 */

import { Mailbox, validMailboxId } from "./mailbox.js";
import { allowedOrigin, corsGate, withCors } from "./cors.js";
import {
  FETCH_TIMEOUT_MS,
  MAX_BODY_BYTES,
  USAGE_CACHE_MS,
  analyticsBearerToken,
  clientIP,
  credentialTtlSeconds,
  decideCap,
  fetchWithTimeout,
  iceServersDocument,
  missingRequiredSecrets,
  monthlyCapBytes,
  webMonthlyCapBytes,
  readUsageBytes,
  usageAnalyticsQuery,
  utcMonthDateRange,
  validSessionInviteShape,
} from "./policy.js";
import {
  MailboxQuota,
  applyQuota,
  rateAllows,
  emptyQuotaState,
  quotaLimits,
  quotaScope,
  quotaResponse,
} from "./quota.js";

const GENERATE_URL =
  "https://rtc.live.cloudflare.com/v1/turn/keys/{key}/credentials/generate-ice-servers";
const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const SESSION_QUOTA_BYTES = 256 * 1024 * 1024;

let quotaStates = {
  turn: emptyQuotaState(),
  mailbox: emptyQuotaState(),
  web: emptyQuotaState(),
};
let usageCache = null;

export function resetWorkerState() {
  quotaStates = {
    turn: emptyQuotaState(),
    mailbox: emptyQuotaState(),
    web: emptyQuotaState(),
  };
  usageCache = null;
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

function errorResponse(status, code) {
  return jsonResponse(status, { error: code });
}

async function readCredentialBody(request) {
  const length = request.headers.get("Content-Length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) {
    if (request.body) void request.body.cancel().catch(() => {});
    return null;
  }
  const reader = request.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  let complete = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) { complete = true; break; }
      if (!(value instanceof Uint8Array) || size + value.byteLength > MAX_BODY_BYTES) return null;
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (size === 0) return null;
  return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
}

function parseMailboxPath(path) {
  const parts = String(path || "").split("/");
  const first = parts.findIndex(Boolean);
  if (parts[first] !== "mailbox") {
    return null;
  }
  // Match the canonical pathname used by the mailbox quota scope and backend.
  if (first !== 1 || parts.length < 3 || parts.length > 4 ||
      !validMailboxId(parts[2]) || (parts.length === 4 && !parts[3])) {
    return { invalid: true };
  }
  return { id: parts[2], slot: parts[3] || "" };
}

function applyQuotaEnv(env) {
  const quotaEnv = {
    TURN_RATE_LIMIT_PER_MINUTE: env.TURN_RATE_LIMIT_PER_MINUTE,
    MAILBOX_RATE_LIMIT_PER_MINUTE: env.MAILBOX_RATE_LIMIT_PER_MINUTE,
    MAILBOX_NEW_BUCKETS_PER_MINUTE: env.MAILBOX_NEW_BUCKETS_PER_MINUTE,
    MAILBOX_DAILY_REQUESTS: env.MAILBOX_DAILY_REQUESTS,
    MAILBOX_DAILY_ROW_WRITES: env.MAILBOX_DAILY_ROW_WRITES,
    MAILBOX_DAILY_GB_S: env.MAILBOX_DAILY_GB_S,
    MAILBOX_PREFIX_DAILY_REQUESTS: env.MAILBOX_PREFIX_DAILY_REQUESTS,
    MAILBOX_PREFIX_DAILY_ROW_WRITES: env.MAILBOX_PREFIX_DAILY_ROW_WRITES,
    MAILBOX_PREFIX_DAILY_GB_S: env.MAILBOX_PREFIX_DAILY_GB_S,
    MAILBOX_NET_DAILY_REQUESTS: env.MAILBOX_NET_DAILY_REQUESTS,
    MAILBOX_NET_DAILY_ROW_WRITES: env.MAILBOX_NET_DAILY_ROW_WRITES,
    MAILBOX_NET_DAILY_GB_S: env.MAILBOX_NET_DAILY_GB_S,
    MAILBOX_RATE_PREFIX_DAILY: env.MAILBOX_RATE_PREFIX_DAILY,
    WEB_DAILY_REQUESTS: env.WEB_DAILY_REQUESTS,
  };
  globalThis.WEBJAM_QUOTA_ENV = quotaEnv;
  return quotaEnv;
}

function requireHttps(request) {
  const url = new URL(request.url);
  if (url.protocol === "https:") {
    return null;
  }
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
    return null;
  }
  return errorResponse(403, "https");
}

async function enforceAccess(request, env, deps, nowMs, rowWrites, charge = "all", web = false, rehearsal = null, hostSigned = false) {
  if (typeof deps.enforceAccess === "function") {
    return deps.enforceAccess(request, nowMs, rowWrites, charge, web, hostSigned);
  }
  if (web) {
    if ((typeof env.MAILBOX_QUOTA?.idFromName !== "function" ||
         typeof env.MAILBOX_QUOTA?.get !== "function") &&
        env.ENVIRONMENT !== "development") {
      return errorResponse(503, "misconfigured");
    }
    // One persistent web counter spans both endpoints. Keep the original
    // mailbox/TURN caps too; a browser request never escapes those budgets.
    const denied = await enforceScope(request, env, nowMs, rowWrites, charge, "web", rehearsal, hostSigned);
    if (denied) return denied;
  }
  // A registration's exemption follows only a confirmed, unspent seat.
  const routeSigned = hostSigned && (!rehearsal?.register || rehearsal.result === "approved");
  return enforceScope(request, env, nowMs, rowWrites, charge,
    quotaScope(new URL(request.url).pathname), null, routeSigned);
}

// Read-only per-minute check, so a flood of forged signatures is refused
// before any Ed25519 verify. Mirrors the first check of the charged call.
async function rateGate(request, env, deps, nowMs, web) {
  if (typeof deps.enforceAccess === "function") return null;
  const scopes = web ? ["web", "mailbox"] : ["mailbox"];
  const ip = clientIP(request.headers);
  for (const scope of scopes) {
    if (env.MAILBOX_QUOTA && typeof env.MAILBOX_QUOTA.idFromName === "function") {
      try {
        const stub = env.MAILBOX_QUOTA.get(env.MAILBOX_QUOTA.idFromName(scope));
        const response = await stub.fetch(new Request("https://quota/check", {
          method: "POST",
          headers: {
            "CF-Connecting-IP": ip,
            "X-WebJam-Now": String(nowMs),
            "X-WebJam-Quota-Scope": scope,
            "X-WebJam-Quota-Charge": "peek",
          },
        }));
        if (response.status === 429) return response;
      } catch {
        return null;
      }
    } else if (!rateAllows(quotaStates[scope], { ip, nowMs, limits: quotaLimits(applyQuotaEnv(env), scope) })) {
      return quotaResponse(429, "rate", nowMs);
    }
  }
  return null;
}

async function enforceScope(request, env, nowMs, rowWrites, charge, scope, rehearsal = null, hostSigned = false) {
  const ip = clientIP(request.headers);
  if (env.MAILBOX_QUOTA && typeof env.MAILBOX_QUOTA.idFromName === "function") {
    try {
      const stub = env.MAILBOX_QUOTA.get(env.MAILBOX_QUOTA.idFromName(scope));
      const response = await stub.fetch(
        new Request("https://quota/check", {
          method: "POST",
          headers: {
            "CF-Connecting-IP": ip,
            "X-WebJam-Now": String(nowMs),
            "X-WebJam-Row-Writes": String(rowWrites),
            "X-WebJam-Quota-Scope": scope,
            "X-WebJam-Quota-Charge": charge,
            ...(hostSigned ? { "X-WebJam-Host-Signed": "1" } : {}),
            ...(rehearsal ? { "X-Rehearsal-Digest": rehearsal.digest,
              "X-Rehearsal-Register": rehearsal.register ? "1" : "0" } : {}),
          },
        }),
      );
      if (rehearsal && response.status === 200) {
        rehearsal.result = response.headers.get("X-Rehearsal-Result");
      }
      return response.status === 200 ? null : response;
    } catch {
      return errorResponse(503, "unavailable");
    }
  }
  const decision = applyQuota(quotaStates[scope], {
    ip,
    nowMs,
    rowWrites,
    limits: quotaLimits(applyQuotaEnv(env), scope),
    charge,
    // Isolate memory cannot confirm an unspent registration.
    hostSigned: hostSigned && !rehearsal?.register,
  });
  if (decision.allow) {
    return null;
  }
  return quotaResponse(decision.status, decision.code, nowMs);
}

function isWebsocketUpgrade(request) {
  return String(request.headers.get("Upgrade") || "").toLowerCase() === "websocket";
}

function mailboxCountsDaily(status) {
  return status === 101 || (status >= 200 && status < 300);
}

function closeAcceptedSocket(response) {
  const socket = response && response.webSocket;
  if (!socket || typeof socket.close !== "function") {
    return;
  }
  try {
    socket.close(1013, "quota");
  } catch {
    // The Durable Object waiter can already be gone.
  }
}

async function handleMailbox(request, env, deps, mailbox, nowMs, web) {
  if (mailbox.invalid) {
    return errorResponse(404, "not_found");
  }
  // POST pre-charges the later TTL delete (alarm or expired GET) so those
  // mailbox rows cannot write unpaid. DELETE is the live clear.
  const writes =
    request.method === "POST" ? 2 : request.method === "DELETE" ? 1 : 0;
  // Only a non-mutating handshake must accept before the daily charge.
  // POST/DELETE that merely carry Upgrade still mutate if they run first.
  const websocket = isWebsocketUpgrade(request) && writes === 0;
  let hostSigned = false;
  if (request.headers.has("X-WebJam-Host-Signature")) {
    const limited = await rateGate(request, env, deps, nowMs, web);
    if (limited) return limited;
    hostSigned = await hostMailboxSigned(request, env, nowMs);
  }
  const denied = await enforceAccess(
    request,
    env,
    deps,
    nowMs,
    websocket ? 0 : writes,
    websocket ? "rate" : "all",
    web,
    null,
    hostSigned,
  );
  if (denied) {
    return denied;
  }
  let response;
  if (typeof deps.mailboxFetch === "function") {
    response = await deps.mailboxFetch(request, mailbox, nowMs);
  } else if (!env.MAILBOX || typeof env.MAILBOX.idFromName !== "function") {
    response = errorResponse(503, "misconfigured");
  } else {
    const headers = new Headers(request.headers);
    headers.delete("X-WebJam-Host-Signed");
    headers.set("X-WebJam-Now", String(nowMs));
    try {
      const stub = env.MAILBOX.get(env.MAILBOX.idFromName(mailbox.id));
      response = await stub.fetch(new Request(request, { headers }));
    } catch {
      response = errorResponse(503, "unavailable");
    }
  }
  if (websocket && mailboxCountsDaily(response.status)) {
    const charged = await enforceAccess(request, env, deps, nowMs, writes, "daily", web, null, hostSigned);
    if (charged) {
      closeAcceptedSocket(response);
      return charged;
    }
  }
  return response;
}

export async function handleRequest(request, env, deps = {}) {
  env ??= {};
  const origin = allowedOrigin(request, env);
  const blocked = requireHttps(request);
  if (blocked) return withCors(blocked, origin);
  // Origin checks and preflight must finish before any quota/mailbox DO call.
  const cors = corsGate(request, env);
  if (cors) return cors;
  return withCors(await handleAllowedRequest(request, env, deps), origin);
}

async function handleAllowedRequest(request, env, deps) {
  applyQuotaEnv(env ?? {});
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const nowMs = Number(deps.nowMs ?? Date.now());
  const url = new URL(request.url);
  const path = url.pathname;
  let web = request.headers.has("Origin") || url.searchParams.get("client") === "web";
  const mailbox = parseMailboxPath(path);
  if (mailbox) {
    return handleMailbox(request, env, deps, mailbox, nowMs, web);
  }
  if (request.method !== "POST") {
    return errorResponse(405, "method");
  }
  if (path !== "/turn-credentials") {
    return errorResponse(404, "not_found");
  }

  const preliminaryWeb = web;
  const rateDenied = await enforceAccess(request, env, deps, nowMs, 0, "rate", preliminaryWeb);
  if (rateDenied) return rateDenied;

  let body;
  try {
    body = await readCredentialBody(request);
  } catch {
    return errorResponse(403, "unauthorized");
  }
  const registration = body != null && Object.hasOwn(body, "rehearsal_proof");
  if (!validSessionInviteShape(body)) {
    return errorResponse(403, "unauthorized");
  }
  if (web && body.client !== "web") {
    return errorResponse(403, "unauthorized");
  }
  web ||= body.client === "web";
  const rehearsal = web ? await rehearsalAction(request, body, env, nowMs) : null;
  if (registration && !rehearsal?.register) return errorResponse(403, "unauthorized");
  // Only a verified Ed25519 host proof is host-signed; a bare digest is not.
  // The quota DO further drops the flag unless the digest is still unspent.
  const hostSigned = rehearsal?.register === true;
  if (web && !preliminaryWeb) {
    const webRateDenied = await enforceScope(request, env, nowMs, 0, "rate", "web",
      hostSigned ? { digest: rehearsal.digest, register: true } : null, hostSigned);
    if (webRateDenied) return webRateDenied;
  }
  const denied = await enforceAccess(request, env, deps, nowMs, 0, "daily", web, rehearsal, hostSigned);
  if (denied) return denied;
  if (registration && rehearsal.result !== "approved") return errorResponse(409, "unavailable");

  const desktopKeyId = String(env.TURN_KEY_ID ?? "").trim();
  const webKeyId = String(env.WEB_TURN_KEY_ID ?? "").trim();
  const keyId = web ? webKeyId : desktopKeyId;
  const apiToken = String((web ? env.WEB_TURN_KEY_API_TOKEN : env.TURN_KEY_API_TOKEN) ?? "").trim();
  if (missingRequiredSecrets(env).length > 0 ||
      (web && (!webKeyId || !apiToken)) ||
      (webKeyId && webKeyId === desktopKeyId)) {
    return errorResponse(503, "misconfigured");
  }
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const timeoutMs = Number(deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS);

  const capBytes = monthlyCapBytes(env.TURN_MONTHLY_CAP_GB);
  const usage = await monthUsageBytes(
    fetchImpl,
    env,
    desktopKeyId,
    accountId,
    nowMs,
    timeoutMs,
  );
  const decision = decideCap(usage?.total, capBytes);
  if (!decision.allow) {
    return errorResponse(decision.code === "cap" ? 429 : 503, decision.code);
  }
  if (web) {
    const webDecision = decideCap(usage?.web, webMonthlyCapBytes(env.WEB_TURN_MONTHLY_CAP_GB));
    if (!webDecision.allow) {
      return errorResponse(webDecision.code === "cap" ? 429 : 503, webDecision.code);
    }
  }

  const ttl = rehearsal?.result === "approved" ? 2100
    : credentialTtlSeconds(env.TURN_CREDENTIAL_TTL_SECONDS, web);
  let generated;
  try {
    generated = await generateIceServers(
      fetchImpl,
      keyId,
      apiToken,
      ttl,
      timeoutMs,
    );
  } catch {
    return errorResponse(503, "unavailable");
  }
  const document = iceServersDocument(generated, SESSION_QUOTA_BYTES);
  if (document == null) {
    return errorResponse(503, "unavailable");
  }
  // Cloudflare normally omits ttl. Report the lifetime actually requested for
  // either client, rather than a default or an unexpected upstream ttl field.
  document.ttl = ttl;
  if (web) {
    document.client = "web";
    // Browser RTCIceServer accepts either representation. Pion requires
    // an array. Leave the URLs intact for both clients' strict checks.
    document.iceServers = document.iceServers.map(server =>
      typeof server?.urls === "string" ? { ...server, urls: [server.urls] } : server);
    // Reviewed exact allocation IPs: https://developers.cloudflare.com/realtime/turn/faq/
    document.allowed_relay_ips = ["141.101.90.1", "162.159.207.1"];
  }
  return jsonResponse(200, document);
}

async function monthUsageBytes(
  fetchImpl,
  env,
  keyId,
  accountId,
  nowMs,
  timeoutMs = FETCH_TIMEOUT_MS,
) {
  const range = utcMonthDateRange(new Date(nowMs));
  const webKeyId = String(env.WEB_TURN_KEY_ID ?? "").trim();
  const cacheKey = `${accountId}:${keyId}:${webKeyId}:${range.monthKey}`;
  if (
    usageCache &&
    usageCache.key === cacheKey &&
    nowMs >= usageCache.fetchedAt &&
    nowMs - usageCache.fetchedAt < USAGE_CACHE_MS
  ) {
    return usageCache.usage;
  }
  const analyticsToken = analyticsBearerToken(env);
  if (!analyticsToken) {
    return null;
  }
  const payload = usageAnalyticsQuery(
    accountId,
    keyId,
    range.dateFrom,
    range.dateTo,
    webKeyId,
  );
  let response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      GRAPHQL_URL,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${analyticsToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(payload),
      },
      timeoutMs,
    );
  } catch {
    return null;
  }
  if (response.status !== 200) {
    return null;
  }
  let parsed;
  try {
    parsed = await response.json();
  } catch {
    return null;
  }
  const bytes = readUsageBytes(parsed);
  const webBytes = webKeyId ? readUsageBytes(parsed, "webUsage") : 0;
  if (bytes == null || webBytes == null || !Number.isFinite(bytes + webBytes)) {
    return null;
  }
  const usage = { total: bytes + webBytes, web: webBytes };
  usageCache = { key: cacheKey, usage, fetchedAt: nowMs };
  return usage;
}

async function generateIceServers(
  fetchImpl,
  keyId,
  apiToken,
  ttl,
  timeoutMs = FETCH_TIMEOUT_MS,
) {
  const url = GENERATE_URL.replace("{key}", encodeURIComponent(keyId));
  const response = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ ttl }),
    },
    timeoutMs,
  );
  if (response.status !== 201 && response.status !== 200) {
    throw new Error("generate");
  }
  return response.json();
}

export { Mailbox, MailboxQuota };

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};
