// Runs the real Worker code (worker/src/index.js) in Node against an
// in-memory copy of the database and a stand-in Dodo, and checks how a
// purchase reaches its account: by webhook, by the backup check while the
// buyer waits, by the cron, and by the admin "Link" action; and what the
// setup check says about the webhook endpoint. Nothing leaves this machine.
//
//   node tools/worker-test/payments.mjs
//
// Needs Node 22.5 or later (node:sqlite).

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../worker');
const worker = (await import(path.join(root, 'src/index.js'))).default;
const auth = await import(path.join(root, 'src/auth.js'));
const { WEBHOOK_EVENTS } = await import(path.join(root, 'src/dodo.js'));

// ── A D1 stand-in over SQLite ────────────────────────────────────────────────
function d1(withPaymentHealth = true) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(path.join(root, 'schema.sql'), 'utf8'));
  for (const f of readdirSync(path.join(root, 'migrations')).sort()) {
    if (!withPaymentHealth && f.startsWith('0010')) continue;
    db.exec(readFileSync(path.join(root, 'migrations', f), 'utf8'));
  }
  const norm = (v) => v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v;
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a.map(norm)),
    first: async (col) => { const r = db.prepare(sql).get(...args) || null; return r && col ? r[col] : r; },
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { raw: db, prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map(s => s.run())) };
}

// ── A Dodo stand-in ──────────────────────────────────────────────────────────
const dodo = {
  sessions: {},   // cks_* -> { payment_id, payment_status }
  payments: {},   // pay_* -> payment record
  balances: {},   // cus_* -> credits
  webhooks: { status: 200, data: [] },
  calls: [],
  nextSession: 1,
};
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === 'string' ? input : input.url);
  if (u.host !== 'test.dodopayments.com') throw new Error('unexpected fetch to ' + u.host);
  const method = init.method || 'GET';
  dodo.calls.push(`${method} ${u.pathname}`);
  let m;
  if (method === 'POST' && u.pathname === '/checkouts') {
    const id = `cks_${dodo.nextSession++}`;
    const body = JSON.parse(init.body);
    dodo.sessions[id] = { payment_id: null, payment_status: null, metadata: body.metadata };
    return reply(200, { session_id: id, checkout_url: `https://checkout.test/${id}` });
  }
  if ((m = /^\/checkouts\/(cks_\w+)$/.exec(u.pathname))) {
    const s = dodo.sessions[m[1]];
    return s ? reply(200, { id: m[1], created_at: new Date().toISOString(), ...s }) : reply(404, {});
  }
  if ((m = /^\/payments\/(pay_\w+)$/.exec(u.pathname))) {
    return dodo.payments[m[1]] ? reply(200, dodo.payments[m[1]]) : reply(404, {});
  }
  if (u.pathname === '/payments') {
    return reply(200, { items: Object.values(dodo.payments).filter(p => p.status === 'succeeded') });
  }
  if ((m = /^\/credit-entitlements\/[^/]+\/balances\/([^/]+)$/.exec(u.pathname))) {
    return dodo.balances[m[1]] != null ? reply(200, { balance: String(dodo.balances[m[1]]) }) : reply(404, {});
  }
  if (u.pathname === '/webhooks') {
    return dodo.webhooks.status === 200 ? reply(200, { data: dodo.webhooks.data, done: true, iterator: null }) : reply(dodo.webhooks.status, {});
  }
  if ((m = /^\/credit-entitlements\/([^/]+)$/.exec(u.pathname))) {
    return reply(200, { name: 'Videos', precision: 0, overage_enabled: false, rollover_enabled: false, business_id: 'bus_test' });
  }
  if ((m = /^\/products\/([^/]+)$/.exec(u.pathname))) {
    const pack = m[1] === 'pdt_pack';
    return reply(200, {
      name: m[1], is_recurring: !pack, license_key_enabled: false, tax_inclusive: true,
      price: { price: pack ? 600 : 500, discount_bps: 0, tax_inclusive: true, payment_frequency_count: 1, payment_frequency_interval: 'Month' },
      credit_entitlements: [{ credit_entitlement_id: 'cent_test', credits_amount: pack ? '25' : '20', expires_after_days: pack ? 365 : 30 }],
    });
  }
  return reply(404, { note: 'stand-in has no ' + u.pathname });
};

// ── The Worker's environment ─────────────────────────────────────────────────
const SECRET_BYTES = new Uint8Array(32).map((_, i) => i + 7);
const WEBHOOK_SECRET = 'whsec_' + Buffer.from(SECRET_BYTES).toString('base64');
const kv = new Map();
function makeEnv(db) {
  return {
    DB: db,
    CACHE: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    ALLOWED_EXTENSION_IDS: 'testextensionid',
    SESSION_SECRET: 'local-test-session-secret-0123456789',
    GOOGLE_CLIENT_ID: 'local.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'local',
    IP_SALT: 'local',
    ADMIN_TOKEN: 'local-admin',
    DODO_MODE: 'test', DODO_API_KEY: 'local-key', DODO_BUSINESS_ID: 'bus_test', DODO_CREDIT_ID: 'cent_test',
    DODO_PRODUCTS: 'starter=pdt_starter,pro=pdt_pro,max=pdt_max,pack=pdt_pack',
    DODO_WEBHOOK_SECRET: WEBHOOK_SECRET,
  };
}
const ORIGIN = 'chrome-extension://testextensionid';
const BASE = 'https://roughcut-api.example.workers.dev';
// The cron hands its work to waitUntil; the test waits for it like the runtime would.
const pending = [];
const ctx = { waitUntil: (p) => { pending.push(p); } };
const cron = async (env) => { await worker.scheduled({}, env, ctx); await Promise.all(pending.splice(0)); };

async function app(env, route, { uid, email, install = 'install_' + (uid || 'none').padEnd(16, 'x'), body = {} } = {}) {
  const token = uid ? await auth.mintSession(env, uid, email) : null;
  const res = await worker.fetch(new Request(BASE + route, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.9', 'content-type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify({ installId: install, ...body }),
  }), env, ctx);
  return { status: res.status, body: await res.json() };
}

async function admin(env, route, method = 'GET') {
  const res = await worker.fetch(new Request(BASE + route + (route.includes('?') ? '&' : '?') + 'k=local-admin', { method }), env, ctx);
  const text = await res.text();
  let body = text; try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, body };
}

async function webhook(env, type, data, { business = 'bus_test' } = {}) {
  const raw = JSON.stringify({ business_id: business, type, timestamp: new Date().toISOString(), data });
  const id = 'msg_' + Math.random().toString(36).slice(2);
  const ts = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey('raw', SECRET_BYTES, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${raw}`))).toString('base64');
  const res = await worker.fetch(new Request(BASE + '/v1/dodo/webhook', {
    method: 'POST', headers: { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${mac}` }, body: raw,
  }), env, ctx);
  return { status: res.status, text: await res.text() };
}

// A buyer pays at Dodo: the session and the payment records Dodo would hold.
function pay(sessionId, paymentId, customerId, email, { credits = 20, metadata } = {}) {
  const s = dodo.sessions[sessionId];
  s.payment_id = paymentId; s.payment_status = 'succeeded';
  dodo.payments[paymentId] = {
    payment_id: paymentId, status: 'succeeded', checkout_session_id: sessionId, created_at: new Date().toISOString(),
    customer: { customer_id: customerId, email }, metadata: metadata || s.metadata, subscription_id: null,
    total_amount: 500, currency: 'USD', business_id: 'bus_test',
  };
  dodo.balances[customerId] = credits;
  return dodo.payments[paymentId];
}

// ── Checks ───────────────────────────────────────────────────────────────────
let failed = 0, passed = 0;
function check(name, ok, detail) {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
}
const nonceFor = (db, uid) => db.raw.prepare('SELECT nonce, session_id FROM checkouts WHERE uid = ? ORDER BY created_at DESC').get(uid);
const ops = (db, key) => db.raw.prepare('SELECT detail, n FROM ops_state WHERE key = ?').get(key);
const problem = (db, pay_) => db.raw.prepare('SELECT reason FROM link_problems WHERE payment_id = ?').get(pay_);

{
  const db = d1();
  const env = makeEnv(db);

  // W1: the normal way: the webhook arrives and links the buyer.
  const a = { uid: 'g_alice', email: 'alice@example.com' };
  let r = await app(env, '/v1/checkout', { ...a, body: { plan: 'starter' } });
  check('W1 checkout opens', r.status === 200 && /checkout\.test/.test(r.body.url), r.body);
  let row = nonceFor(db, a.uid);
  const pA = pay(row.session_id, 'pay_A', 'cus_A', a.email);
  let wh = await webhook(env, 'payment.succeeded', pA);
  r = await app(env, '/v1/account', a);
  check('W1 webhook links the buyer', wh.status === 200 && r.body.linked === true && r.body.paid === 20, { wh, linked: r.body.linked, paid: r.body.paid });
  check('W1 admin knows the last webhook and how the purchase linked',
    ops(db, 'webhook_ok')?.detail === 'payment.succeeded' && ops(db, 'purchase_linked')?.detail === 'webhook');

  // W2: a renewal carries the used-up checkout tag; nothing is flagged.
  wh = await webhook(env, 'payment.succeeded', { ...pA, payment_id: 'pay_A2', checkout_session_id: null });
  check('W2 renewal is not reported as a problem', wh.status === 200 && !problem(db, 'pay_A2'));

  // B1: the webhook never arrives; the panel's polling finds the payment.
  const b = { uid: 'g_bob', email: 'bob@example.com' };
  await app(env, '/v1/checkout', { ...b, body: { plan: 'pack' } });
  row = nonceFor(db, b.uid);
  r = await app(env, '/v1/account', b);
  check('B1 before paying: still free, checkout asked about once', r.body.linked === false &&
    dodo.calls.filter(c => c === `GET /checkouts/${row.session_id}`).length === 1, { linked: r.body.linked });
  pay(row.session_id, 'pay_B', 'cus_B', b.email, { credits: 25 });
  r = await app(env, '/v1/account', b);
  check('B2 polling again within 30 s does not ask Dodo again', r.body.linked === false &&
    dodo.calls.filter(c => c === `GET /checkouts/${row.session_id}`).length === 1);
  db.raw.prepare('UPDATE checkouts SET checked_at = checked_at - 31000 WHERE uid = ?').run(b.uid);
  r = await app(env, '/v1/account', b);
  check('B3 30 s later the paid checkout links in the same reply', r.body.linked === true && r.body.paid === 25, { linked: r.body.linked, paid: r.body.paid });
  check('B3 the checkout is used up and the admin sees "backup check"',
    !nonceFor(db, b.uid) && ops(db, 'purchase_linked')?.detail === 'backup check' && ops(db, 'purchase_linked_without_webhook'));
  wh = await webhook(env, 'payment.succeeded', dodo.payments.pay_B);
  r = await app(env, '/v1/account', b);
  check('B4 the late webhook changes nothing', wh.status === 200 && r.body.paid === 25 && !problem(db, 'pay_B'));

  // C1: nobody is watching; the cron finds it.
  const c = { uid: 'g_cara', email: 'cara@example.com' };
  await app(env, '/v1/checkout', { ...c, body: { plan: 'starter' } });
  row = nonceFor(db, c.uid);
  pay(row.session_id, 'pay_C', 'cus_C', c.email);
  db.raw.prepare('UPDATE checkouts SET created_at = created_at - 600000 WHERE uid = ?').run(c.uid);
  await cron(env);
  check('C1 the 10-minute job links a paid checkout nobody is watching',
    Boolean(db.raw.prepare('SELECT 1 FROM links WHERE uid = ?').get(c.uid)));

  // C2: an abandoned checkout is asked about rarely, then not at all.
  const d = { uid: 'g_dan', email: 'dan@example.com' };
  await app(env, '/v1/checkout', { ...d, body: { plan: 'starter' } });
  row = nonceFor(db, d.uid);
  db.raw.prepare('UPDATE checkouts SET created_at = created_at - 600000, checked_at = NULL WHERE uid = ?').run(d.uid);
  const before = dodo.calls.length;
  await cron(env);
  await cron(env);
  const asked = dodo.calls.slice(before).filter(x => x === `GET /checkouts/${row.session_id}`).length;
  db.raw.prepare('UPDATE checkouts SET created_at = created_at - 4 * 86400000, checked_at = NULL WHERE uid = ?').run(d.uid);
  const before2 = dodo.calls.length;
  await cron(env);
  const asked2 = dodo.calls.slice(before2).filter(x => x === `GET /checkouts/${row.session_id}`).length;
  check('C2 an unpaid checkout: once per run window, never after 3 days', asked === 1 && asked2 === 0, { asked, asked2 });

  // R1-R3: refusals are recorded for the admin page, with a reason.
  wh = await webhook(env, 'payment.succeeded', { payment_id: 'pay_R1', status: 'succeeded', customer: { customer_id: 'cus_R1', email: 'r1@example.com' },
    metadata: { rc: 'f'.repeat(32) }, checkout_session_id: 'cks_gone' });
  check('R1 a payment whose checkout record is gone is listed', wh.status === 200 && problem(db, 'pay_R1')?.reason === 'checkout_record_gone');
  await app(env, '/v1/checkout', { ...d, body: { plan: 'pack' } });
  row = nonceFor(db, d.uid);
  wh = await webhook(env, 'payment.succeeded', { payment_id: 'pay_R2', status: 'succeeded', customer: { customer_id: 'cus_R2' },
    metadata: { rc: row.nonce }, checkout_session_id: 'cks_someone_else' });
  check('R2 a payment through a different checkout is refused and listed', problem(db, 'pay_R2')?.reason === 'checkout_session_mismatch' &&
    !db.raw.prepare('SELECT 1 FROM links WHERE customer_id = ?').get('cus_R2'));
  wh = await webhook(env, 'payment.succeeded', { payment_id: 'pay_R3', status: 'succeeded', customer: { customer_id: 'cus_R3' }, metadata: {} });
  check('R3 a payment with no checkout tag is listed', problem(db, 'pay_R3')?.reason === 'no_checkout_tag');
  wh = await webhook(env, 'payment.succeeded', { payment_id: 'pay_X' }, { business: 'bus_other' });
  check('R4 a webhook for another business is noted', wh.text === 'ignored' && ops(db, 'webhook_other_business')?.detail === 'payment.succeeded');

  // A1-A6: the admin page.
  dodo.payments.pay_R1 = { payment_id: 'pay_R1', status: 'succeeded', customer: { customer_id: 'cus_R1', email: 'erin@example.com' },
    metadata: { rc: 'f'.repeat(32) }, checkout_session_id: 'cks_gone', created_at: new Date().toISOString(), total_amount: 600, currency: 'USD' };
  r = await admin(env, '/admin/unlinked');
  const listed = (r.body.payments || []).map(p => p.payment);
  check('A1 the admin list shows paid-but-not-linked payments only', r.body.ok && listed.includes('pay_R1') && !listed.includes('pay_A') && !listed.includes('pay_B'), listed);
  r = await admin(env, '/admin/link?pay=pay_R1', 'GET');
  check('A2 linking needs a POST', r.status === 405);
  r = await admin(env, '/admin/link?pay=pay_R1', 'POST');
  check('A3 without an email it refuses, saying why', r.status === 409 && /checkout record is gone/.test(r.body.reason), r.body);
  const erin = { uid: 'g_erin', email: 'erin.g@example.com' };
  await app(env, '/v1/account', erin);
  r = await admin(env, '/admin/link?pay=pay_R1&email=erin.g@example.com', 'POST');
  check('A4 a different email at Dodo needs "Link anyway"', r.status === 409 && r.body.needsForce === true, r.body);
  r = await admin(env, '/admin/link?pay=pay_R1&email=nobody@example.com', 'POST');
  check('A5 an email no account has used is refused', r.status === 409 && /no Roughcut account/.test(r.body.reason));
  r = await admin(env, '/admin/link?pay=pay_R1&email=erin.g@example.com&force=1', 'POST');
  dodo.balances.cus_R1 = 25;
  const erinAcct = await app(env, '/v1/account', erin);
  check('A6 "Link anyway" links it and the customer sees the credits', r.body.ok && r.body.linked && erinAcct.body.linked && erinAcct.body.paid === 25 && !problem(db, 'pay_R1'),
    { r: r.body, paid: erinAcct.body.paid });
  r = await admin(env, '/admin/link?pay=pay_R1', 'POST');
  check('A7 linking twice says it is already linked', r.body.ok && r.body.already);
  r = await worker.fetch(new Request(BASE + '/admin/link?pay=pay_R1&k=wrong', { method: 'POST' }), env, ctx);
  check('A8 a wrong admin token gets nothing', r.status === 404);
  r = await admin(env, '/admin/stats');
  check('A9 the stats carry the payment section', r.body.payments?.ready === true && r.body.payments.lastWebhook && r.body.payments.problems.length >= 2,
    { lastLinked: r.body.payments?.lastLinked, problems: r.body.payments?.problems.length });
  r = await admin(env, '/admin');
  check('A10 the admin page loads with its Payments section', r.status === 200 && /Paid but not linked/.test(r.body));

  // H1-H6: the setup check reads the webhook endpoint by content.
  const url = BASE + '/v1/dodo/webhook';
  const hook = (over) => ({ id: 'ep_1', url, description: '', disabled: false, filter_types: [...WEBHOOK_EVENTS], created_at: '', updated_at: '', metadata: {}, ...over });
  const hookProblems = async () => (await admin(env, '/admin/dodo-check')).body.problems.filter(p => /webhook/i.test(p));
  dodo.webhooks = { status: 200, data: [hook()] };
  let hp = await hookProblems();
  check('H1 the right endpoint with all 27 events: no webhook problems', hp.length === 0, hp);
  dodo.webhooks = { status: 200, data: [hook({ filter_types: WEBHOOK_EVENTS.filter(e => e !== 'payment.succeeded') })] };
  hp = await hookProblems();
  check('H2 payment.succeeded not ticked: flagged (the 20 Dec failure)', hp.some(p => /payment\.succeeded/.test(p) && /no purchase reaches an account/.test(p)), hp);
  dodo.webhooks = { status: 200, data: [hook({ disabled: true })] };
  hp = await hookProblems();
  check('H3 endpoint disabled: flagged', hp.some(p => /disabled/.test(p)), hp);
  dodo.webhooks = { status: 200, data: [hook({ url: BASE + '/webhook' })] };
  hp = await hookProblems();
  check('H4 wrong path: flagged as no endpoint', hp.some(p => /no endpoint sends to/.test(p)), hp);
  dodo.webhooks = { status: 401, data: [] };
  hp = await hookProblems();
  check('H5 the key cannot list webhooks: says to check by hand', hp.some(p => /check Developer → Webhooks by hand/.test(p)), hp);
  dodo.webhooks = { status: 200, data: [hook({ filter_types: WEBHOOK_EVENTS.filter(e => !e.startsWith('refund.')) })] };
  const chk = (await admin(env, '/admin/dodo-check')).body;
  check('H6 events the server does not use yet are a note, not a problem',
    chk.problems.filter(p => /webhook/i.test(p)).length === 0 && chk.webhook.notes.some(n => /refund\.succeeded/.test(n)), chk.webhook.notes);
}

{
  // M1-M2: deployed before the 0010 database step: payments work as before.
  const db = d1(false);
  const env = makeEnv(db);
  const f = { uid: 'g_fay', email: 'fay@example.com' };
  let r = await app(env, '/v1/checkout', { ...f, body: { plan: 'starter' } });
  const row = nonceFor(db, f.uid);
  r = await app(env, '/v1/account', f);
  check('M1 without the 0010 step the account still answers', r.status === 200 && r.body.signedIn === true, r.status);
  const p = pay(row.session_id, 'pay_F', 'cus_F', f.email);
  const wh = await webhook(env, 'payment.succeeded', p);
  r = await app(env, '/v1/account', f);
  check('M2 without the 0010 step the webhook still links', wh.status === 200 && r.body.linked === true);
  const st = await admin(env, '/admin/stats');
  check('M3 the admin page says the step is missing', st.status === 200 && st.body.payments.ready === false);
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
