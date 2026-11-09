// Google sign-in. An entitlement belongs to a Google account, so that someone
// who pays on one computer has it on the next one, and so that reinstalling
// Chrome does not destroy what they bought. Free videos are counted per
// account too, so a reinstall cannot mint a fresh allowance, and nothing that
// spends a credit runs without a session.
//
// The extension never holds the client secret and never sees a Google token.
// It runs the browser half of the flow, hands us an authorization code, and
// gets back a session token of our own. Everything that decides who owns an
// entitlement happens here, against Google's published keys.

const DISCOVERY_URL = 'https://accounts.google.com/.well-known/openid-configuration';

// Google's own Cache-Control governs how long these are held; these are only
// the fallbacks for a response that does not say.
const DISCOVERY_FALLBACK_TTL = 3600;
const JWKS_FALLBACK_TTL = 3600;
const MIN_TTL = 300;

// Not renewed here. Every video needs a session now, so when one lapses the
// extension first tries a silent Google sign-in before asking the person.
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 60;
// Signing input and clock skew allowance, in seconds.
const CLOCK_SKEW = 120;

export const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

export function signInConfigured(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.SESSION_SECRET);
}

// ── Google's endpoints and keys ──────────────────────────────────────────────

// Cached rather than hardcoded: Google publishes these and has moved them
// before. A fetch failure falls back to the cached copy even past its TTL,
// because a stale endpoint list is better than refusing everyone.
async function cachedJson(env, cacheKey, url, fallbackTtl) {
  const hit = await env.CACHE.get(cacheKey, 'json').catch(() => null);
  if (hit && hit.until > Date.now()) return hit.body;

  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    console.error('google fetch failed', cacheKey, err && err.message);
    return hit ? hit.body : null;
  }
  if (!res.ok) {
    console.error('google fetch status', cacheKey, res.status);
    return hit ? hit.body : null;
  }
  const body = await res.json().catch(() => null);
  if (!body) return hit ? hit.body : null;

  const ttl = Math.max(MIN_TTL, maxAge(res.headers.get('cache-control')) || fallbackTtl);
  await env.CACHE.put(cacheKey, JSON.stringify({ body, until: Date.now() + ttl * 1000 }),
    { expirationTtl: ttl + MIN_TTL }).catch(() => {});
  return body;
}

function maxAge(header) {
  const m = /max-age=(\d+)/i.exec(header || '');
  return m ? Number(m[1]) : 0;
}

async function discovery(env) {
  return cachedJson(env, 'google:openid-configuration', DISCOVERY_URL, DISCOVERY_FALLBACK_TTL);
}

// A key rotation changes the kid, and a cached key set that predates it would
// otherwise fail every sign-in until its TTL ran out. An unknown kid refetches
// once, bypassing the cache.
async function keyFor(env, kid, jwksUri) {
  const read = async (fresh) => {
    if (fresh) await env.CACHE.delete('google:jwks').catch(() => {});
    const set = await cachedJson(env, 'google:jwks', jwksUri, JWKS_FALLBACK_TTL);
    return set && Array.isArray(set.keys) ? set.keys.find(k => k.kid === kid) : null;
  };
  return (await read(false)) || (await read(true));
}

// ── The sign-in exchange ─────────────────────────────────────────────────────

// Returns { uid, email } or { error }. Never throws: the caller is answering a
// user who is waiting to summarize a video or to pay.
export async function completeSignIn(env, { code, codeVerifier, redirectUri }) {
  if (!signInConfigured(env)) return { error: 'SIGNIN_UNAVAILABLE' };
  if (!code || !codeVerifier || !redirectUri) return { error: 'BAD_AUTH_REQUEST' };

  const conf = await discovery(env);
  if (!conf || !conf.token_endpoint || !conf.jwks_uri) return { error: 'SIGNIN_UNAVAILABLE' };

  // Google requires the secret even with PKCE: its token endpoint does not
  // advertise "none" as an authentication method. That is the whole reason the
  // exchange happens here rather than in the extension.
  const form = new URLSearchParams({
    code,
    code_verifier: codeVerifier,
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });

  let res;
  try {
    res = await fetch(conf.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  } catch (err) {
    console.error('token exchange unreachable', err && err.message);
    return { error: 'SIGNIN_UNAVAILABLE' };
  }

  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.id_token) {
    // Google's error body names the cause (a reused code, a redirect_uri that
    // does not match the registered one); it must not reach the user, but it
    // is the only way to debug a misconfigured client.
    console.error('token exchange refused', res.status, JSON.stringify(data || {}).slice(0, 300));
    return { error: 'SIGNIN_REFUSED' };
  }

  const claims = await verifyIdToken(env, data.id_token, conf);
  if (!claims) return { error: 'SIGNIN_REFUSED' };
  return { uid: claims.sub, email: claims.email || null };
}

// Verifies Google's signature over the token and every claim that decides
// whether it was minted for us. A token that fails any check buys nothing.
export async function verifyIdToken(env, idToken, conf = null) {
  const parts = String(idToken).split('.');
  if (parts.length !== 3) return null;

  let header, payload;
  try {
    header = JSON.parse(utf8(b64urlToBytes(parts[0])));
    payload = JSON.parse(utf8(b64urlToBytes(parts[1])));
  } catch {
    return null;
  }

  // "none" and the HMAC algorithms would let anyone mint a token; RS256 is the
  // only algorithm Google signs id tokens with.
  if (!header || header.alg !== 'RS256' || !header.kid) return null;

  const c = conf || await discovery(env);
  if (!c || !c.jwks_uri) return null;
  const jwk = await keyFor(env, header.kid, c.jwks_uri);
  if (!jwk) return null;

  let ok = false;
  try {
    const key = await crypto.subtle.importKey('jwk', jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key,
      b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch (err) {
    console.error('id token verify failed', err && err.message);
    return null;
  }
  if (!ok) return null;

  const now = Math.floor(Date.now() / 1000);
  if (!ISSUERS.has(payload.iss)) return null;
  // Without this a token minted for a different application would be accepted.
  if (payload.aud !== env.GOOGLE_CLIENT_ID) return null;
  if (!payload.sub) return null;
  if (!(Number(payload.exp) > now - CLOCK_SKEW)) return null;
  if (payload.iat && Number(payload.iat) > now + CLOCK_SKEW) return null;

  // An unverified address could be anyone's; it is only used for the receipt
  // and for showing the person which account they are signed in as.
  const email = payload.email && payload.email_verified ? String(payload.email) : null;
  return { sub: String(payload.sub), email };
}

// ── Our own session token ────────────────────────────────────────────────────
//
// Google's token is used once, at sign-in, and then discarded. What the
// extension stores is this: signed by us, carrying nothing but the account it
// belongs to, so a stolen copy cannot be replayed against Google.

export async function mintSession(env, uid, email) {
  const body = bytesToB64url(new TextEncoder().encode(JSON.stringify({
    uid, email, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  })));
  return `${body}.${await sign(env, body)}`;
}

// Returns { uid, email } or null. Null covers both "no token" and "not a token
// we signed", because the caller treats them the same way.
export async function readSession(env, token) {
  if (!token || !env.SESSION_SECRET) return null;
  const dot = String(token).lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);

  let expected;
  try { expected = await sign(env, body); } catch { return null; }
  if (!timingSafeEqual(mac, expected)) return null;

  let payload;
  try { payload = JSON.parse(utf8(b64urlToBytes(body))); } catch { return null; }
  if (!payload || !payload.uid) return null;
  if (!(Number(payload.exp) > Math.floor(Date.now() / 1000))) return null;
  return { uid: String(payload.uid), email: payload.email || null };
}

async function sign(env, body) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return bytesToB64url(new Uint8Array(mac));
}

export function bearer(request) {
  const h = request.headers.get('authorization') || '';
  return /^Bearer (.+)$/i.exec(h)?.[1] || null;
}

// ── Encoding ─────────────────────────────────────────────────────────────────

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const utf8 = (bytes) => new TextDecoder().decode(bytes);

function b64urlToBytes(s) {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(pad + '='.repeat((4 - (pad.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
