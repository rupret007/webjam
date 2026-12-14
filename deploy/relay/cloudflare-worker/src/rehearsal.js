// One short-lived commitment per admitted seat, shared by the host and guest.
// The signer lives on the isolated room host. Never store an invitation or token.
const encoder = new TextEncoder();
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const decode = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

export async function rehearsalAction(request, body, env, nowMs) {
  const publicKey = env.REHEARSAL_HOST_PUBLIC_KEY;
  if (!publicKey || !/^[\w-]{42}[AEIMQUYcgkosw048]$/.test(publicKey)) return null;
  if (!/^[a-f0-9]{64}$/.test(body.session_id) || !/^[\w-]{43}$/.test(body.invite_token)) return null;
  const text = encoder.encode(body.session_id + ":" + body.invite_token);
  const digest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", text)));
  if (!Object.hasOwn(body, "rehearsal_proof")) return { digest };
  if (request.headers.has("Origin") || typeof body.rehearsal_proof !== "string"
      || !/^[\w-]{96}$/.test(body.rehearsal_proof)) return null;
  try {
    const proof = decode(body.rehearsal_proof);
    const at = Number(new DataView(proof.buffer).getBigUint64(0));
    if (!Number.isSafeInteger(at) || Math.abs(nowMs - at) > 30000) return null;
    const key = await crypto.subtle.importKey("raw", decode(publicKey), "Ed25519", false, ["verify"]);
    const message = encoder.encode(["webjam-rehearsal-v1", new URL(request.url).origin, at, digest].join("\n"));
    if (!await crypto.subtle.verify("Ed25519", key, proof.subarray(8), message)) return null;
    return { digest, register: true };
  } catch { return null; }
}

// Optional host mailbox signature: "<unix seconds>.<64-byte Ed25519, base64url>".
// Anything missing, stale or invalid is simply unsigned; it is never an error.
export async function hostMailboxSigned(request, env, nowMs) {
  const publicKey = env.REHEARSAL_HOST_PUBLIC_KEY;
  const header = request.headers.get("X-WebJam-Host-Signature");
  if (!header || request.headers.has("Origin")) return false;
  if (!publicKey || !/^[\w-]{42}[AEIMQUYcgkosw048]$/.test(publicKey)) return false;
  const match = /^(\d{1,12})\.([\w-]{86})$/.exec(header);
  if (!match) return false;
  const at = Number(match[1]);
  if (!Number.isSafeInteger(at) || Math.abs(nowMs - at * 1000) > 30000) return false;
  try {
    const key = await crypto.subtle.importKey("raw", decode(publicKey), "Ed25519", false, ["verify"]);
    const message = encoder.encode(["webjam-host-mailbox-v1", request.method, new URL(request.url).pathname, at].join("\n"));
    return await crypto.subtle.verify("Ed25519", key, decode(match[2]), message);
  } catch { return false; }
}

// Executed inside the existing web daily quota read/modify/write, without
// extra storage calls. Retain spent entries until signature replay is impossible.
export function applyRehearsal(state, request, now) {
  const seats = (state.rehearsals ?? []).filter(s => s.until > now);
  if (seats.length) state.rehearsals = seats;
  else delete state.rehearsals;
  const digest = request.headers.get("X-Rehearsal-Digest");
  if (!digest || !/^[a-f0-9]{64}$/.test(digest)) return "";
  const seat = seats.find(s => s.digest === digest);
  if (request.headers.get("X-Rehearsal-Register") === "1") {
    if (seat || seats.length >= 16) return "";
    seats.push({ digest, until: now + 180000, remaining: 1 });
    state.rehearsals = seats;
    return "approved";
  }
  if (!seat || seat.remaining <= 0) return "";
  seat.remaining--;
  return "approved";
}
