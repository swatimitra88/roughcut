// Dodo Payments client. Everything that touches money or a customer record goes
// through here, so the rest of the Worker never builds a Dodo URL itself.
//
// Credits live in Dodo, not in our database: Dodo grants them when a plan
// renews or a pack is bought, and we debit them per video. That keeps one
// source of truth for a balance a customer paid for.

export function dodoBase(env) {
  return env.DODO_MODE === 'live' ? 'https://live.dodopayments.com' : 'https://test.dodopayments.com';
}

// "starter=pdt_...,pack=pdt_..." in wrangler.toml, so switching to live mode
// is a config change rather than a code change.
export function plans(env) {
  const out = {};
  for (const pair of String(env.DODO_PRODUCTS || '').split(',')) {
    const [name, id] = pair.split('=').map(s => s && s.trim());
    if (name && id) out[name] = id;
  }
  return out;
}

export function planForProduct(env, productId) {
  const entry = Object.entries(plans(env)).find(([, id]) => id === productId);
  return entry ? entry[0] : null;
}

export const ONE_TIME_PLANS = new Set(['pack']);

// Never throws. A dropped connection comes back as status 0, so callers that
// hold a customer's money can always decide what to do instead of unwinding
// past their refund logic.
async function call(env, method, path, body, auth = true) {
  try {
    const res = await fetch(`${dodoBase(env)}${path}`, {
      method,
      headers: {
        ...(auth ? { Authorization: `Bearer ${env.DODO_API_KEY}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
    return { status: res.status, data };
  } catch (err) {
    console.error('dodo unreachable', method, path.split('/')[1], err && err.message);
    return { status: 0, data: null };
  }
}

// Worth one more try with the same idempotency key: the first attempt may or
// may not have landed, and the key makes a second landing impossible.
const retryable = (s) => s === 0 || s === 429 || s >= 500;

const ledgerPath = (env, customerId) =>
  `/credit-entitlements/${env.DODO_CREDIT_ID}/balances/${customerId}/ledger-entries`;

// Returns { ok, balance } or { ok:false, reason }. A reused idempotency key
// means this exact debit already landed, so it counts as success.
export async function debit(env, customerId, amount, idempotencyKey, metadata) {
  const body = {
    entry_type: 'debit',
    amount: String(amount),
    idempotency_key: idempotencyKey,
    reason: 'Roughcut video analysis',
    metadata: metadata || null,
  };
  let r = await call(env, 'POST', ledgerPath(env, customerId), body);
  if (retryable(r.status)) r = await call(env, 'POST', ledgerPath(env, customerId), body);

  if (r.status === 201 || r.status === 200) return { ok: true, balance: Number(r.data.balance_after) };
  if (r.status === 409) return { ok: true, balance: null, replay: true };
  // Dodo answers 400 for both "insufficient balance" and a malformed body, and
  // our body is fixed, so a 400 here is read as "not enough credits". A 404 is
  // a customer who has never been granted any.
  if (r.status === 400 || r.status === 404) {
    console.error('dodo debit refused', r.status, JSON.stringify(r.data).slice(0, 300));
    return { ok: false, reason: 'insufficient' };
  }
  console.error('dodo debit failed', r.status, JSON.stringify(r.data).slice(0, 300));
  return { ok: false, reason: 'unavailable' };
}

// A refund is a new grant rather than a reversal of the debit. It is given no
// expiry: capping it at 30 days quietly voided refunds on one-year pack
// credits, because Dodo spends the oldest grant first.
export async function credit(env, customerId, amount, idempotencyKey, reason) {
  const body = { entry_type: 'credit', amount: String(amount), idempotency_key: idempotencyKey, reason };
  let r = await call(env, 'POST', ledgerPath(env, customerId), body);
  if (retryable(r.status)) r = await call(env, 'POST', ledgerPath(env, customerId), body);
  if (r.status === 201 || r.status === 200) return { ok: true, balance: Number(r.data.balance_after) };
  if (r.status === 409) return { ok: true, balance: null };
  console.error('dodo credit failed', r.status, JSON.stringify(r.data).slice(0, 300));
  return { ok: false };
}

// null means "could not ask", which callers must not show as zero.
export async function balance(env, customerId) {
  const r = await call(env, 'GET', `/credit-entitlements/${env.DODO_CREDIT_ID}/balances/${customerId}`);
  if (r.status === 200) return Number(r.data.balance) || 0;
  if (r.status === 404) return 0;
  console.error('dodo balance failed', r.status);
  return null;
}

// One payment record; null when Dodo says there is no such payment; and
// { unavailable: true } when Dodo could not be asked (network, 429, 5xx). The
// caller must treat that last one as "try later", never as "no".
export async function getPayment(env, paymentId) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(paymentId || ''))) return null;
  let r = await call(env, 'GET', `/payments/${paymentId}`);
  if (retryable(r.status)) r = await call(env, 'GET', `/payments/${paymentId}`);
  if (retryable(r.status)) {
    console.error('dodo payment lookup unavailable', r.status);
    return { unavailable: true };
  }
  return r.status === 200 && r.data && typeof r.data === 'object' ? r.data : null;
}

// One subscription record, the same object Dodo sends in subscription.*
// webhooks; null when there is none; { unavailable: true } when Dodo could
// not be asked.
export async function getSubscription(env, subscriptionId) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(subscriptionId || ''))) return null;
  let r = await call(env, 'GET', `/subscriptions/${subscriptionId}`);
  if (retryable(r.status)) r = await call(env, 'GET', `/subscriptions/${subscriptionId}`);
  if (retryable(r.status)) {
    console.error('dodo subscription lookup unavailable', r.status);
    return { unavailable: true };
  }
  return r.status === 200 && r.data && typeof r.data === 'object' ? r.data : null;
}

// Where a checkout session stands: { payment_id, payment_status } once the
// buyer has paid or tried to; null when Dodo says there is no such session;
// { unavailable: true } when Dodo could not be asked. The backup for a missed
// webhook asks this before it asks for the payment itself.
export async function getCheckoutStatus(env, sessionId) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(sessionId || ''))) return null;
  const r = await call(env, 'GET', `/checkouts/${sessionId}`);
  if (retryable(r.status)) return { unavailable: true };
  return r.status === 200 && r.data && typeof r.data === 'object' ? r.data : null;
}

// Every webhook endpoint in this mode's Dodo account. { status } alone when
// Dodo would not list them (a key without that permission answers 401/403),
// so the setup check can say "check by hand" instead of "no endpoint".
export async function listWebhooks(env) {
  const out = [];
  let iterator = null;
  for (let page = 0; page < 5; page++) {
    const r = await call(env, 'GET', `/webhooks?limit=50${iterator ? `&iterator=${encodeURIComponent(iterator)}` : ''}`);
    if (r.status !== 200 || !r.data || !Array.isArray(r.data.data)) return { status: r.status, endpoints: null };
    out.push(...r.data.data);
    if (r.data.done || !r.data.iterator) break;
    iterator = r.data.iterator;
  }
  return { status: 200, endpoints: out };
}

// Succeeded payments since `sinceMs`, newest first, at most `max`. Read only,
// for the admin list of payments that reached no account.
export async function listSucceededPayments(env, sinceMs, max = 300) {
  const out = [];
  const since = new Date(sinceMs).toISOString();
  for (let page = 0; out.length < max; page++) {
    const r = await call(env, 'GET',
      `/payments?status=succeeded&created_at_gte=${encodeURIComponent(since)}&page_size=100&page_number=${page}`);
    if (r.status !== 200 || !r.data || !Array.isArray(r.data.items)) return { status: r.status, items: null };
    out.push(...r.data.items);
    if (r.data.items.length < 100) break;
  }
  return { status: 200, items: out.slice(0, max) };
}

// The events the live and test webhook endpoints must send. The server acts
// on payment.succeeded (gives the buyer their account's credits),
// payment.failed (tells the panel it didn't go through) and every
// subscription event (the plan shown, and the guard against paying twice).
// The rest move money or access too; they are ticked so each one lands in the
// log and Dodo's delivery history, ready for when the server acts on them.
export const WEBHOOK_EVENTS_USED = [
  'payment.succeeded', 'payment.failed',
  'subscription.active', 'subscription.cancelled', 'subscription.expired', 'subscription.failed',
  'subscription.on_hold', 'subscription.past_due', 'subscription.paused', 'subscription.unpaused',
  'subscription.plan_changed', 'subscription.renewed', 'subscription.updated',
  'subscription.payment_method_inactive', 'subscription.update_payment_method',
];
export const WEBHOOK_EVENTS = [
  ...WEBHOOK_EVENTS_USED,
  'payment.cancelled', 'payment.processing',
  'refund.succeeded', 'refund.failed',
  'dispute.opened', 'dispute.accepted', 'dispute.expired', 'dispute.lost',
  'credit.added', 'credit.expired',
  'checkout_session.blocked', 'payout.success',
];

// `email` is the Google address signed in to Roughcut. A first purchase
// starts its new customer with it, so the receipt goes to the account the
// credits go to, and support can match one to the other.
export async function createCheckout(env, { productId, nonce, customerId, email, plan }) {
  const session = (withEmail) => ({
    product_cart: [{ product_id: productId, quantity: 1 }],
    // The nonce, not the install id, is what travels through Dodo. It only
    // means something to our database, so a leaked payment record cannot be
    // used to spend anyone's credits.
    metadata: { rc: nonce },
    ...(customerId
      ? { customer: { customer_id: customerId } }
      // By default Dodo files a payment under any existing customer with the
      // same email. Typing someone else's email at checkout would then link
      // this browser to that person's credits. A first purchase from a
      // browser always starts a customer of its own, prefilled address or not.
      : { feature_flags: { always_create_new_customer: true }, ...(withEmail ? { customer: { email } } : {}) }),
    return_url: returnUrl(env, plan),
  });
  let r = await call(env, 'POST', '/checkouts', session(Boolean(email)));
  // Should Dodo refuse the prefilled address, the checkout opens without it,
  // as it did before, rather than not at all.
  if (email && !customerId && r.status >= 400 && r.status < 500) {
    console.error('dodo checkout refused the email', r.status, JSON.stringify(r.data).slice(0, 300));
    r = await call(env, 'POST', '/checkouts', session(false));
  }
  if ((r.status === 200 || r.status === 201) && r.data && r.data.checkout_url) {
    return { url: r.data.checkout_url, sessionId: r.data.session_id || null };
  }
  console.error('dodo checkout failed', r.status, JSON.stringify(r.data).slice(0, 300));
  return null;
}

// The thanks page names what was bought from ?plan=. Dodo adds the payment's
// outcome to this address on the way back; the page reads both.
function returnUrl(env, plan) {
  const base = env.CHECKOUT_RETURN_URL || 'https://rough-cut.in/thanks';
  try {
    const u = new URL(base);
    if (plan) u.searchParams.set('plan', plan);
    return u.toString();
  } catch {
    return base;
  }
}

export async function portalLink(env, customerId) {
  const r = await call(env, 'POST', `/customers/${customerId}/customer-portal/session`);
  if ((r.status === 200 || r.status === 201) && r.data) return r.data.link || null;
  console.error('dodo portal failed', r.status);
  return null;
}

// ── Webhooks (Standard Webhooks spec, which Dodo follows) ────────────────────

const TOLERANCE_SECONDS = 5 * 60;

export async function verifyWebhook(secret, headers, rawBody) {
  const id = headers.get('webhook-id');
  const ts = headers.get('webhook-timestamp');
  const sigHeader = headers.get('webhook-signature');
  if (!secret || !id || !ts || !sigHeader) return false;

  // Stale or future-dated deliveries are refused so a captured request cannot
  // be replayed later.
  const now = Math.floor(Date.now() / 1000);
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(now - tsNum) > TOLERANCE_SECONDS) return false;

  let keyBytes;
  try {
    keyBytes = base64ToBytes(secret.startsWith('whsec_') ? secret.slice(6) : secret);
  } catch {
    console.error('webhook secret is not base64');
    return false;
  }
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${rawBody}`));
  const expected = bytesToBase64(new Uint8Array(mac));

  // The header can carry several signatures during a secret rotation.
  return sigHeader.split(' ').some(part => {
    const [version, sig] = part.split(',');
    return version === 'v1' && sig && timingSafeEqual(sig, expected);
  });
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
