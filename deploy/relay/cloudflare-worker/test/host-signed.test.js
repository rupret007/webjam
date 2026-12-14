import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest, resetWorkerState } from "../src/worker.js";
import { MailboxQuota } from "../src/quota.js";
import { memoryQuotaStorage } from "./quota-memory.js";

const NOW = Date.parse("2026-10-15T00:00:00Z");
const ID = "ab".repeat(32);
const PATH = `/mailbox/${ID}/offer`;

function quotaEnv(extra) {
  const objects = new Map();
  const quotaEnv = { MAILBOX_RATE_LIMIT_PER_MINUTE: "100", ...extra };
  return {
    ...quotaEnv,
    MAILBOX_QUOTA: {
      idFromName: (scope) => scope,
      get(scope) {
        if (!objects.has(scope)) {
          objects.set(scope, new MailboxQuota({ storage: memoryQuotaStorage().storage }, quotaEnv));
        }
        return objects.get(scope);
      },
    },
  };
}

async function fixture(extra) {
  resetWorkerState();
  const { publicKey, privateKey } = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const publicValue = Buffer.from(await crypto.subtle.exportKey("raw", publicKey)).toString("base64url");
  const config = quotaEnv({ REHEARSAL_HOST_PUBLIC_KEY: publicValue, ...extra });
  const deps = { nowMs: NOW, mailboxFetch: async () => new Response(null, { status: 204 }) };
  const sign = async (at, method = "GET", path = PATH, host = "worker.test") => {
    const data = new TextEncoder().encode(["webjam-host-mailbox-v2", host, method, path, at].join("\n"));
    const sig = await crypto.subtle.sign("Ed25519", privateKey, data);
    return `${at}.${Buffer.from(sig).toString("base64url")}`;
  };
  const call = (headers = {}, method = "GET", path = PATH, host = "worker.test") => handleRequest(
    new Request(`https://${host}${path}?client=web`, {
      method, headers: { "CF-Connecting-IP": "203.0.113.10", ...headers },
      ...(method === "POST" ? { body: "{}" } : {}),
    }), config, deps);
  return { call, sign, deps };
}

const at = NOW / 1000;

test("a forged host-signed flag header is ignored", async () => {
  const { call } = await fixture({ MAILBOX_PREFIX_DAILY_REQUESTS: "3" });
  for (let i = 0; i < 3; i++) assert.equal((await call({ "X-WebJam-Host-Signed": "1" })).status, 204);
  assert.equal((await call({ "X-WebJam-Host-Signed": "1" })).status, 429);
});

test("a signed host skips prefix caps but still hits the global cap", async () => {
  const { call, sign } = await fixture({ MAILBOX_PREFIX_DAILY_REQUESTS: "3", MAILBOX_DAILY_REQUESTS: "8" });
  const header = { "X-WebJam-Host-Signature": await sign(at) };
  for (let i = 0; i < 8; i++) assert.equal((await call(header)).status, 204, `request ${i}`);
  const denied = await call(header);
  assert.equal(denied.status, 429);
  // Unsigned traffic from the same IP is still capped by the prefix budget.
  assert.equal((await call()).status, 429);
});

test("a signed host skips prefix row-write caps", async () => {
  const { call, sign } = await fixture({ MAILBOX_PREFIX_DAILY_ROW_WRITES: "6" });
  const unsigned = await call({}, "POST");
  assert.equal(unsigned.status, 204);
  let denied = 0;
  for (let i = 0; i < 4; i++) if ((await call({}, "POST")).status === 429) denied++;
  assert.ok(denied > 0, "unsigned POSTs hit the prefix row-write cap");
  const header = { "X-WebJam-Host-Signature": await sign(at, "POST") };
  for (let i = 0; i < 10; i++) assert.equal((await call(header, "POST")).status, 204, `signed ${i}`);
});

test("a stale or bad signature is counted as unsigned, not rejected", async () => {
  const { call, sign } = await fixture({ MAILBOX_PREFIX_DAILY_REQUESTS: "3" });
  const good = await sign(at);
  const variants = [
    await sign(at - 31),
    await sign(at, "POST"),
    // First char of the signature body (the last one carries only padding bits).
    good.replace(/\.(.)/, (_m, c) => `.${c === "A" ? "B" : "A"}`),
    "garbage",
  ];
  let served = 0;
  for (const value of variants) {
    const response = await call({ "X-WebJam-Host-Signature": value });
    if (response.status === 204) served++;
    else assert.equal(response.status, 429);
  }
  // Each counted against the prefix cap of 3, so the 4th is refused.
  assert.equal(served, 3);
});

// Cap 1: an unsigned request is served once, then refused; a signed one keeps going.
// `signedAt` is the signed GET for PATH on worker.test; the request may differ.
async function countsAsUnsigned(signedAt, method = "GET", path = PATH, host = "worker.test") {
  const { call, sign } = await fixture({ MAILBOX_PREFIX_DAILY_REQUESTS: "1" });
  const h = { "X-WebJam-Host-Signature": await sign(signedAt) };
  const first = await call(h, method, path, host);
  const second = await call(h, method, path, host);
  return first.status === 204 && second.status === 429;
}

test("a signature replayed on another path, mailbox, method or host is unsigned", async () => {
  assert.equal(await countsAsUnsigned(at), false, "control: the original request stays exempt");
  assert.equal(await countsAsUnsigned(at, "GET", `/mailbox/${ID}/answer`), true, "other path");
  assert.equal(await countsAsUnsigned(at, "GET", `/mailbox/${"cd".repeat(32)}/offer`), true, "other mailbox");
  assert.equal(await countsAsUnsigned(at, "DELETE"), true, "other method");
  assert.equal(await countsAsUnsigned(at, "GET", PATH, "other.test"), true, "other host");
});

test("the signature window is 5 s ahead to 30 s behind", async () => {
  assert.equal(await countsAsUnsigned(at + 6), true, "6 s in the future");
  assert.equal(await countsAsUnsigned(at - 29), false, "29 s in the past");
});

test("a rate-limited flood with forged signatures never reaches Ed25519 verify", async () => {
  const { call, sign } = await fixture({ MAILBOX_RATE_LIMIT_PER_MINUTE: "2" });
  const forged = (await sign(at)).replace(/\.(.)/, (_m, c) => `.${c === "A" ? "B" : "A"}`);
  const header = { "X-WebJam-Host-Signature": forged };
  const original = crypto.subtle.verify;
  let verifies = 0;
  crypto.subtle.verify = function (...args) { verifies++; return original.apply(this, args); };
  try {
    for (let i = 0; i < 2; i++) assert.equal((await call(header)).status, 204);
    assert.equal(verifies, 2);
    for (let i = 0; i < 5; i++) assert.equal((await call(header)).status, 429);
    assert.equal(verifies, 2, "no verify once the per-minute rate is exhausted");
  } finally {
    crypto.subtle.verify = original;
  }
});
