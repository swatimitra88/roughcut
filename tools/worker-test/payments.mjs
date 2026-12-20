// Runs the real Worker code (worker/src/index.js) in Node against an
// in-memory copy of the database and a stand-in Dodo, and checks how a
// purchase reaches its account: by webhook, by the backup check while the
// buyer waits, by the cron, and by the admin "Link" action; and what the
// setup check says about the webhook endpoint. Nothing leaves this machine.
//
//   node tools/worker-test/payments.mjs
//
// Needs Node 22.13 or later (node:sqlite without a flag).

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
  subscriptions: {}, // sub_* -> subscription record
  payments: {},   // pay_* -> payment record
  balances: {},   // cus_* -> credits
  webhooks: { status: 200, data: [] },
  calls: [],
  nextSession: 1,
  fail: {},       // path prefix -> how many more times to answer 503
};
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === 'string' ? input : input.url);
  if (u.host !== 'test.dodopayments.com') throw new Error('unexpected fetch to ' + u.host);
  const method = init.method || 'GET';
  dodo.calls.push(`${method} ${u.pathname}`);
  for (const [prefix, n] of Object.entries(dodo.fail)) {
    if (n > 0 && u.pathname.startsWith(prefix)) { dodo.fail[prefix] = n - 1; return reply(503, {}); }
  }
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
  if ((m = /^\/subscriptions\/(sub_\w+)$/.exec(u.pathname))) {
    return dodo.subscriptions[m[1]] ? reply(200, dodo.subscriptions[m[1]]) : reply(404, {});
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
const ADMIN = 'local-admin-0123456789abcdefghijklmnop';
const limiter = { blockAdmin: false };
function makeEnv(db) {
  return {
    DB: db,
    CACHE: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
    RATE_LIMITER: { limit: async ({ key }) => ({ success: !(limiter.blockAdmin && key.startsWith('admin:')) }) },
    ALLOWED_EXTENSION_IDS: 'testextensionid',
    SESSION_SECRET: 'local-test-session-secret-0123456789',
    GOOGLE_CLIENT_ID: 'local.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'local',
    IP_SALT: 'local',
    ADMIN_TOKEN: ADMIN,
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
  const res = await worker.fetch(new Request(BASE + route + (route.includes('?') ? '&' : '?') + 'k=' + ADMIN, { method }), env, ctx);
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
const problem = (db, pay_) => db.raw.prepare('SELECT reason FROM link_problems WHERE payment_id = ? AND dismissed_at IS NULL').get(pay_);
const planOf = (db, cus) => db.raw.prepare('SELECT plan, status, subscription_id FROM customers WHERE customer_id = ?').get(cus);
const ago = (db, sql, ms, ...args) => db.raw.prepare(sql).run(ms, ...args);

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
  r = await admin(env, '/admin/link?pay=pay_R1&email=nobody@example.com&force=erin.g@example.com', 'POST');
  check('A5b "Link anyway" for one email does not carry over to another', r.status === 409 && !r.body.linked, r.body);
  r = await admin(env, '/admin/link?pay=pay_R1&email=erin.g@example.com&force=erin.g@example.com', 'POST');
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
  check('H4 wrong path: flagged as an address that does not exist', hp.some(p => /does not exist/.test(p) && /404/.test(p)), hp);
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


{
  // Fixes from the 21 Dec review. Each check failed before its fix.
  const db = d1();
  const env = makeEnv(db);
  const acct = (n) => ({ uid: 'g_' + n, email: n + '@example.com' });
  const linkedUid = (uid) => db.raw.prepare('SELECT customer_id FROM links WHERE uid = ?').get(uid);

  // F1: the backup check beats a working webhook; the webhook corrects the label.
  const a = acct('fix1');
  await app(env, '/v1/checkout', { ...a, body: { plan: 'pack' } });
  let row = nonceFor(db, a.uid);
  const pA = pay(row.session_id, 'pay_F1', 'cus_F1', a.email);
  let r = await app(env, '/v1/account', a);
  check('F1 backup links first', r.body.linked === true && ops(db, 'purchase_linked')?.detail === 'backup check');
  await webhook(env, 'payment.succeeded', pA);
  check('F1 the webhook arriving after it relabels the last link "webhook"', ops(db, 'purchase_linked')?.detail === 'webhook');

  // F2: a refunded payment is never linked by the backup or the admin page, and is not listed.
  const b = acct('fix2');
  await app(env, '/v1/checkout', { ...b, body: { plan: 'pack' } });
  row = nonceFor(db, b.uid);
  const pB = pay(row.session_id, 'pay_F2', 'cus_F2', b.email);
  pB.refund_status = 'full';
  r = await app(env, '/v1/account', b);
  check('F2 a refunded payment is not linked by the backup check, and its checkout is closed quietly',
    r.body.linked === false && !problem(db, 'pay_F2') && !nonceFor(db, b.uid));
  r = await admin(env, '/admin/unlinked');
  check('F2 a refunded payment is not listed as "paid and see nothing"', r.body.ok && !(r.body.payments || []).some(x => x.payment === 'pay_F2'));
  r = await admin(env, '/admin/link?pay=pay_F2', 'POST');
  check('F2 the Link button refuses a refunded payment', r.status === 409 && /refunded/.test(r.body.reason), r.body);
  const pD = { ...pB, payment_id: 'pay_F2d', refund_status: null, disputes: [{ dispute_status: 'dispute_opened' }] };
  dodo.payments.pay_F2d = pD;
  r = await admin(env, '/admin/link?pay=pay_F2d', 'POST');
  check('F2 the Link button refuses a payment under dispute', r.status === 409 && /disputed/.test(r.body.reason), r.body);

  // F3: a subscription linked without its webhook gets its plan record.
  const c = acct('fix3');
  await app(env, '/v1/checkout', { ...c, body: { plan: 'starter' } });
  row = nonceFor(db, c.uid);
  const pC = pay(row.session_id, 'pay_F3', 'cus_F3', c.email);
  pC.subscription_id = 'sub_F3';
  dodo.subscriptions.sub_F3 = { subscription_id: 'sub_F3', product_id: 'pdt_starter', status: 'active',
    next_billing_date: '2027-01-21T00:00:00Z', customer: { customer_id: 'cus_F3' } };
  r = await app(env, '/v1/account', c);
  check('F3 a subscription linked by the backup shows its plan', r.body.linked && r.body.plan === 'starter' && r.body.status === 'active', { plan: r.body.plan, status: r.body.status });
  r = await app(env, '/v1/checkout', { ...c, body: { plan: 'pro' } });
  check('F3 and a second subscription is refused', r.status === 409 && r.body.error === 'ALREADY_SUBSCRIBED', r.body);

  // F4: two first purchases side by side keep "second customer", with both ids, through a redelivery.
  const d = acct('fix4');
  await app(env, '/v1/checkout', { ...d, install: 'install_fix4_one_xxxx', body: { plan: 'starter' } });
  const r1 = nonceFor(db, d.uid);
  db.raw.prepare('UPDATE checkouts SET created_at = created_at - 20 * 60000 WHERE uid = ?').run(d.uid);
  await app(env, '/v1/checkout', { ...d, install: 'install_fix4_two_xxxx', body: { plan: 'pack' } });
  const r2 = db.raw.prepare('SELECT nonce, session_id FROM checkouts WHERE uid = ? AND nonce != ?').get(d.uid, r1.nonce);
  await webhook(env, 'payment.succeeded', pay(r1.session_id, 'pay_F4a', 'cus_F4a', d.email));
  const second = pay(r2.session_id, 'pay_F4b', 'cus_F4b', d.email);
  await webhook(env, 'payment.succeeded', second);
  await webhook(env, 'payment.succeeded', second);
  const pr = db.raw.prepare('SELECT reason, detail FROM link_problems WHERE payment_id = ?').get('pay_F4b');
  check('F4 a redelivery keeps "second customer" with both customer ids', pr?.reason === 'second_customer' && /cus_F4a/.test(pr.detail) && /cus_F4b/.test(pr.detail), pr);

  // F5: old checkouts that are not due cannot crowd out a young paid one.
  const ins = db.raw.prepare('INSERT INTO checkouts (nonce, install, uid, plan, created_at, session_id, url, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const now = Date.now();
  for (let i = 0; i < 120; i++) {
    const n = (i + 1).toString(16).padStart(32, '0');
    ins.run(n, 'old_install_' + i, 'g_old' + i, 'pack', now - 2 * 86400000, 'cks_old' + i, 'u', now - 3600000);
    dodo.sessions['cks_old' + i] = { payment_id: null, payment_status: null };
  }
  const e = acct('fix5');
  await app(env, '/v1/checkout', { ...e, body: { plan: 'pack' } });
  row = nonceFor(db, e.uid);
  db.raw.prepare('UPDATE checkouts SET created_at = ?, checked_at = ? WHERE uid = ?').run(now - 40 * 60000, now - 15 * 60000, e.uid);
  pay(row.session_id, 'pay_F5', 'cus_F5', e.email);
  await cron(env);
  check('F5 a young paid checkout links even with 120 older open ones', Boolean(linkedUid(e.uid)));

  // F6: the webhook address is read by its parts.
  const host = new URL(BASE).hostname;
  const hook = (url) => ({ id: 'ep_1', url, description: '', disabled: false, filter_types: [...WEBHOOK_EVENTS], created_at: '', updated_at: '', metadata: {} });
  const webhookIssues = async (url) => {
    dodo.webhooks = { status: 200, data: [hook(url)] };
    const b = (await admin(env, '/admin/dodo-check')).body;
    return { problems: b.problems.filter(p => /webhook/i.test(p)), notes: b.webhook.notes };
  };
  let w = await webhookIssues(`https://${host}/v1/dodo/webhook/`);
  const slash = await worker.fetch(new Request(BASE + '/v1/dodo/webhook/', { method: 'POST', body: '{}' }), env, ctx);
  check('F6 a trailing slash is accepted by the server and by the check', w.problems.length === 0 && slash.status === 401, { w, status: slash.status });
  w = await webhookIssues(`https://${host.toUpperCase()}/v1/dodo/webhook`);
  check('F6 an uppercase host is ours, not "another endpoint"', w.problems.length === 0 && !w.notes.some(n => /another endpoint/.test(n)), w);
  w = await webhookIssues(`https://${host}/webhook`);
  check('F6 a wrong path on our host is a problem', w.problems.some(p => /does not exist/.test(p)), w);
  w = await webhookIssues(`http://${host}/v1/dodo/webhook`);
  check('F6 http instead of https is a problem', w.problems.some(p => /https/.test(p)), w);
  w = await webhookIssues(`https://${host}/v1/dodo/webhook?src=dodo`);
  check('F6 a query string is only a note', w.problems.length === 0 && w.notes.some(n => /src=dodo/.test(n)), w);

  // F7: an email two accounts have used is refused.
  const dupe = { payment_id: 'pay_F7', status: 'succeeded', customer: { customer_id: 'cus_F7', email: 'shared@example.com' },
    metadata: {}, created_at: new Date().toISOString(), total_amount: 600, currency: 'USD' };
  dodo.payments.pay_F7 = dupe;
  await app(env, '/v1/account', { uid: 'g_shared_old', email: 'shared@example.com' });
  await app(env, '/v1/account', { uid: 'g_shared_new', email: 'shared@example.com' });
  r = await admin(env, '/admin/link?pay=pay_F7&email=shared@example.com', 'POST');
  check('F7 an email two accounts have used links nothing', r.status === 409 && /2 Roughcut accounts/.test(r.body.reason) &&
    !db.raw.prepare('SELECT 1 FROM links WHERE customer_id = ?').get('cus_F7'), r.body);

  // F8: Dismiss takes a problem off the list, and only by POST.
  r = await admin(env, '/admin/dismiss?pay=pay_F4b', 'GET');
  const getRefused = r.status === 405;
  r = await admin(env, '/admin/dismiss?pay=pay_F4b', 'POST');
  await webhook(env, 'payment.succeeded', second);
  await cron(env);
  const shown = ((await admin(env, '/admin/stats')).body.payments?.problems || []).map(x => x.payment);
  check('F8 Dismiss takes a dealt-with payment off the list and it stays off (POST only)', getRefused && r.body.ok && !problem(db, 'pay_F4b') && !shown.includes('pay_F4b'), shown);

  // F9: one account cannot open unlimited checkouts by changing its browser id.
  const f = acct('fix9');
  let last;
  for (let i = 0; i < 11; i++) last = await app(env, '/v1/checkout', { ...f, install: `install_fix9_${String(i).padStart(8, '0')}`, body: { plan: 'pack' } });
  check('F9 the 11th checkout in a day from one account is refused', last.status === 429, last.status);

  // F10: the admin page is throttled, and a short admin password cannot link.
  limiter.blockAdmin = true;
  const res = await worker.fetch(new Request(BASE + '/admin/stats?k=' + ADMIN, { headers: { 'CF-Connecting-IP': '198.51.100.7' } }), env, ctx);
  limiter.blockAdmin = false;
  check('F10 admin pages are throttled per network', res.status === 429);
  const shortEnv = { ...env, ADMIN_TOKEN: 'short-token' };
  const sr = await worker.fetch(new Request(BASE + '/admin/link?pay=pay_F7&k=short-token', { method: 'POST' }), shortEnv, ctx);
  check('F10 a short admin password can read but not link', sr.status === 403);

  // F11: the account lookup uses an index.
  const plan = db.raw.prepare("EXPLAIN QUERY PLAN SELECT nonce, session_id FROM checkouts WHERE uid = 'x' AND session_id IS NOT NULL AND created_at > 0 ORDER BY created_at DESC LIMIT 3").all();
  check('F11 the per-account checkout lookup uses an index', plan.some(x => /idx_checkouts_uid/.test(x.detail)), plan.map(x => x.detail));
}

{
  // Fixes from the second review (21 Dec). Each check failed before its fix.
  const db = d1();
  const env = makeEnv(db);
  const acct = (n) => ({ uid: 'g_' + n, email: n + '@example.com' });
  const linkedUid = (uid) => db.raw.prepare('SELECT customer_id FROM links WHERE uid = ?').get(uid);
  const sub = (id, cus, status = 'active') => {
    dodo.subscriptions[id] = { subscription_id: id, product_id: 'pdt_starter', status, next_billing_date: '2027-01-21T00:00:00Z', customer: { customer_id: cus } };
    return dodo.subscriptions[id];
  };
  const buySub = async (a, payId, cus, subId) => {
    await app(env, '/v1/checkout', { ...a, body: { plan: 'starter' } });
    const row = nonceFor(db, a.uid);
    const p = pay(row.session_id, payId, cus, a.email);
    p.subscription_id = subId;
    return p;
  };
  const aged = (table, col, ms, where, arg) => db.raw.prepare(`UPDATE ${table} SET ${col} = ${col} - ? WHERE ${where}`).run(ms, arg);

  // G1: one 503 on the subscription lookup is retried.
  const a = acct('g1');
  await buySub(a, 'pay_G1', 'cus_G1', 'sub_G1'); sub('sub_G1', 'cus_G1');
  dodo.fail['/subscriptions/'] = 1;
  await app(env, '/v1/account', a);
  check('G1 one failed subscription lookup is retried and the plan recorded', planOf(db, 'cus_G1')?.status === 'active', planOf(db, 'cus_G1'));

  // G2: Dodo down for the lookup at link time: the cron records the plan later,
  // and meanwhile a second subscription is refused, not opened.
  const b = acct('g2');
  await buySub(b, 'pay_G2', 'cus_G2', 'sub_G2'); sub('sub_G2', 'cus_G2');
  dodo.fail['/subscriptions/'] = 2;
  let r = await app(env, '/v1/account', b);
  const noPlanYet = r.body.linked && !planOf(db, 'cus_G2');
  dodo.fail['/subscriptions/'] = 2;
  r = await app(env, '/v1/checkout', { ...b, body: { plan: 'pro' } });
  const refusedWhileDown = r.status === 503 && r.body.error === 'BILLING_UNAVAILABLE';
  r = await app(env, '/v1/checkout', { ...b, body: { plan: 'pro' } });
  check('G2 with no plan on record, a second subscription is checked at Dodo and refused', noPlanYet && refusedWhileDown && r.status === 409 && r.body.error === 'ALREADY_SUBSCRIBED', { noPlanYet, refusedWhileDown, status: r.status, body: r.body });
  db.raw.prepare('DELETE FROM customers WHERE customer_id = ?').run('cus_G2');
  aged('purchases', 'created_at', 5 * 60000, 'payment_id = ?', 'pay_G2');
  await cron(env);
  check('G2 the cron records the plan Dodo could not give at link time', planOf(db, 'cus_G2')?.status === 'active', planOf(db, 'cus_G2'));

  // G3: Dodo says pending when the purchase links; the cron asks again.
  const c = acct('g3');
  await buySub(c, 'pay_G3', 'cus_G3', 'sub_G3'); sub('sub_G3', 'cus_G3', 'pending');
  await app(env, '/v1/account', c);
  const wasPending = planOf(db, 'cus_G3')?.status === 'pending';
  r = await app(env, '/v1/checkout', { ...c, body: { plan: 'pro' } });
  const pendingRefused = r.status === 409;
  dodo.subscriptions.sub_G3.status = 'active';
  aged('purchases', 'created_at', 5 * 60000, 'payment_id = ?', 'pay_G3');
  await cron(env);
  check('G3 a pending plan blocks a second subscription and is updated once active', wasPending && pendingRefused && planOf(db, 'cus_G3')?.status === 'active', { wasPending, pendingRefused, now: planOf(db, 'cus_G3') });

  // G4: a snapshot never overwrites what a webhook said about the same subscription.
  await webhook(env, 'subscription.cancelled', { ...sub('sub_G1', 'cus_G1', 'cancelled'), customer: { customer_id: 'cus_G1' } });
  dodo.subscriptions.sub_G1.status = 'active';
  aged('purchases', 'created_at', 5 * 60000, 'payment_id = ?', 'pay_G1');
  await cron(env);
  await app(env, '/v1/checkout', { ...a, body: { plan: 'pro' } });
  check('G4 an older Dodo snapshot does not overwrite the webhook\'s newer word', planOf(db, 'cus_G1')?.status === 'cancelled', planOf(db, 'cus_G1'));

  // G5: the webhook and the backup check link at the same moment; the label stays "webhook".
  const d = acct('g5');
  await app(env, '/v1/checkout', { ...d, body: { plan: 'pack' } });
  let row = nonceFor(db, d.uid);
  const pD = pay(row.session_id, 'pay_G5', 'cus_G5', d.email);
  await Promise.all([webhook(env, 'payment.succeeded', pD), app(env, '/v1/account', d)]);
  await webhook(env, 'payment.succeeded', { ...pD, payment_id: 'pay_G5x' }); // no effect, keeps order honest
  const e = acct('g5b');
  await app(env, '/v1/checkout', { ...e, body: { plan: 'pack' } });
  row = nonceFor(db, e.uid);
  const pE = pay(row.session_id, 'pay_G5b', 'cus_G5b', e.email);
  await webhook(env, 'payment.succeeded', pE);
  const g5Label = ops(db, 'purchase_linked')?.detail;
  // The race, staged: the webhook has just linked pay_G5c when the backup
  // check, which read the checkout before it was deleted, finishes.
  const f = acct('g5c');
  await app(env, '/v1/checkout', { ...f, body: { plan: 'pack' } });
  row = nonceFor(db, f.uid);
  pay(row.session_id, 'pay_G5c', 'cus_G5c', f.email);
  db.raw.prepare("INSERT OR REPLACE INTO ops_state (key, at, detail, n) VALUES ('webhook_linked_payment', ?, 'pay_G5c', 1)").run(Date.now());
  db.raw.prepare("UPDATE ops_state SET detail = 'webhook' WHERE key = 'purchase_linked'").run();
  await app(env, '/v1/account', f);
  const raced = ops(db, 'purchase_linked')?.detail;
  // A different purchase found by the backup check still says so.
  const m = acct('g5d');
  await app(env, '/v1/checkout', { ...m, body: { plan: 'pack' } });
  row = nonceFor(db, m.uid);
  pay(row.session_id, 'pay_G5d', 'cus_G5d', m.email);
  await app(env, '/v1/account', m);
  check('G5 the same payment linked by both keeps "webhook"; another found by the backup says "backup check"',
    g5Label === 'webhook' && raced === 'webhook' && Boolean(linkedUid(f.uid)) && ops(db, 'purchase_linked')?.detail === 'backup check',
    { g5Label, raced, after: ops(db, 'purchase_linked')?.detail });

  // G6: a partial refund still links and is listed as partly refunded; a full refund does not.
  const g = acct('g6');
  await app(env, '/v1/checkout', { ...g, body: { plan: 'pack' } });
  row = nonceFor(db, g.uid);
  const pG = pay(row.session_id, 'pay_G6', 'cus_G6', g.email);
  pG.refund_status = 'partial';
  r = await admin(env, '/admin/unlinked');
  const listedPartial = (r.body.payments || []).find(x => x.payment === 'pay_G6');
  r = await app(env, '/v1/account', g);
  check('G6 a partly refunded payment is listed as such and links', listedPartial?.refund === 'partial' && r.body.linked === true, { listedPartial, linked: r.body.linked });

  // G7: an old wrong-path endpoint beside the right one is a note to delete, not a problem.
  const host = new URL(BASE).hostname;
  const hook = (id, url) => ({ id, url, description: '', disabled: false, filter_types: [...WEBHOOK_EVENTS], created_at: '', updated_at: '', metadata: {} });
  dodo.webhooks = { status: 200, data: [hook('ep_good', `https://${host}/v1/dodo/webhook`), hook('ep_old', `https://${host}/webhook`)] };
  let chk = (await admin(env, '/admin/dodo-check')).body;
  const hookProblems = chk.problems.filter(p => /webhook/i.test(p));
  check('G7 a leftover wrong-path endpoint beside the right one: no problem, a note to delete it',
    hookProblems.length === 0 && chk.webhook.notes.some(n => /ep_old/.test(n) && /delete it/.test(n) && /ep_good/.test(n)), { hookProblems, notes: chk.webhook.notes });
  dodo.webhooks = { status: 200, data: [hook('ep_a', `https://${host}/v1/dodo/webhook`), hook('ep_b', `https://${host}/v1/dodo/webhook/`)] };
  chk = (await admin(env, '/admin/dodo-check')).body;
  check('G7 two right endpoints are named in the "keep one" problem', chk.problems.some(p => /2 endpoints \(ep_a, ep_b\)/.test(p)), chk.problems);

  // G8: ten young abandoned checkouts cannot keep an older paid one from its turn.
  const ins = db.raw.prepare('INSERT INTO checkouts (nonce, install, uid, plan, created_at, session_id, url, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const now = Date.now();
  for (let i = 0; i < 12; i++) {
    const n = (0xabc000 + i).toString(16).padStart(32, '0');
    ins.run(n, 'young_' + i, 'g_young' + i, 'pack', now - (3 + i * 2) * 60000, 'cks_young' + i, 'u', now - 10 * 60000);
    dodo.sessions['cks_young' + i] = { payment_id: null, payment_status: null };
  }
  const h = acct('g8');
  await app(env, '/v1/checkout', { ...h, body: { plan: 'pack' } });
  row = nonceFor(db, h.uid);
  db.raw.prepare('UPDATE checkouts SET created_at = ?, checked_at = ? WHERE uid = ?').run(now - 45 * 60000, now - 20 * 60000, h.uid);
  pay(row.session_id, 'pay_G8', 'cus_G8', h.email);
  await cron(env);
  check('G8 the checkout asked longest ago goes first, past younger abandoned ones', Boolean(linkedUid(h.uid)));

  // G9: a two-customer payment keeps its reason and both ids in the table, even after Dismiss.
  const k = acct('g9');
  await app(env, '/v1/checkout', { ...k, install: 'install_g9_one_xxxxxxx', body: { plan: 'starter' } });
  const k1 = nonceFor(db, k.uid);
  db.raw.prepare('UPDATE checkouts SET created_at = created_at - 1200000 WHERE uid = ?').run(k.uid);
  await app(env, '/v1/checkout', { ...k, install: 'install_g9_two_xxxxxxx', body: { plan: 'pack' } });
  const k2 = db.raw.prepare('SELECT session_id FROM checkouts WHERE uid = ? AND nonce != ?').get(k.uid, k1.nonce);
  await webhook(env, 'payment.succeeded', pay(k1.session_id, 'pay_G9a', 'cus_G9a', k.email));
  await webhook(env, 'payment.succeeded', pay(k2.session_id, 'pay_G9b', 'cus_G9b', k.email));
  await admin(env, '/admin/dismiss?pay=pay_G9b', 'POST');
  r = await admin(env, '/admin/unlinked');
  const rowG9 = (r.body.payments || []).find(x => x.payment === 'pay_G9b');
  check('G9 after Dismiss the row still says two customers, with both ids', /another Dodo customer/.test(rowG9?.problem || '') && /cus_G9a/.test(rowG9?.detail || '') && /cus_G9b/.test(rowG9?.detail || ''), rowG9);
}

{
  // Fixes from the third review (21 Dec). Each check failed before its fix.
  const db = d1();
  const env = makeEnv(db);
  const acct = (n) => ({ uid: 'g_' + n, email: n + '@example.com' });
  const linkedUid = (uid) => db.raw.prepare('SELECT customer_id FROM links WHERE uid = ?').get(uid);
  const sub = (id, cus, status = 'active', product = 'pdt_starter') => {
    dodo.subscriptions[id] = { subscription_id: id, product_id: product, status, next_billing_date: '2027-01-21T00:00:00Z', customer: { customer_id: cus } };
    return dodo.subscriptions[id];
  };
  const aged = (table, col, ms, where, arg) => db.raw.prepare(`UPDATE ${table} SET ${col} = ${col} - ? WHERE ${where}`).run(ms, arg);

  // K1: a returning subscriber's new plan is recorded by the cron when the lookup failed at link time.
  const a = acct('k1');
  await app(env, '/v1/checkout', { ...a, body: { plan: 'starter' } });
  let row = nonceFor(db, a.uid);
  const pA = pay(row.session_id, 'pay_K1a', 'cus_K1', a.email); pA.subscription_id = 'sub_K1a';
  await webhook(env, 'payment.succeeded', pA);
  aged('purchases', 'created_at', 40 * 86400000, 'payment_id = ?', 'pay_K1a');
  await webhook(env, 'subscription.cancelled', { ...sub('sub_K1a', 'cus_K1', 'cancelled'), customer: { customer_id: 'cus_K1' } });
  // They buy Pro; the webhook is lost; the backup check links it while Dodo is down for the lookup.
  await app(env, '/v1/checkout', { ...a, body: { plan: 'pro' } });
  row = nonceFor(db, a.uid);
  const pB = pay(row.session_id, 'pay_K1b', 'cus_K1', a.email); pB.subscription_id = 'sub_K1b';
  sub('sub_K1b', 'cus_K1', 'active', 'pdt_pro');
  dodo.fail['/subscriptions/'] = 2;
  db.raw.prepare('UPDATE checkouts SET checked_at = 0 WHERE uid = ?').run(a.uid);
  await app(env, '/v1/account', a);
  const stillOld = planOf(db, 'cus_K1')?.subscription_id === 'sub_K1a';
  aged('purchases', 'created_at', 5 * 60000, 'payment_id = ?', 'pay_K1b');
  await cron(env);
  check('K1 a returning subscriber\'s new plan is recorded by the cron', stillOld && planOf(db, 'cus_K1')?.subscription_id === 'sub_K1b' && planOf(db, 'cus_K1')?.status === 'active', { stillOld, now: planOf(db, 'cus_K1') });

  // K2: a buyer who paid after the cron's first look goes before an older backlog.
  const ins = db.raw.prepare('INSERT INTO checkouts (nonce, install, uid, plan, created_at, session_id, url, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const now = Date.now();
  for (let i = 0; i < 15; i++) {
    const n = (0xdef000 + i).toString(16).padStart(32, '0');
    ins.run(n, 'old2_' + i, 'g_old2_' + i, 'pack', now - (2 + i) * 3600000, 'cks_old2_' + i, 'u', now - 2 * 3600000);
    dodo.sessions['cks_old2_' + i] = { payment_id: null, payment_status: null };
  }
  const b = acct('k2');
  await app(env, '/v1/checkout', { ...b, body: { plan: 'pack' } });
  row = nonceFor(db, b.uid);
  db.raw.prepare('UPDATE checkouts SET created_at = ?, checked_at = ? WHERE uid = ?').run(now - 30 * 60000, now - 20 * 60000, b.uid);
  pay(row.session_id, 'pay_K2', 'cus_K2', b.email);
  await cron(env);
  check('K2 a fresh paid checkout is asked before 15 older abandoned ones', Boolean(linkedUid(b.uid)));

  // K3: a subscription stranded on a second customer still stops a second subscription.
  const c = acct('k3');
  await app(env, '/v1/checkout', { ...c, install: 'install_k3_one_xxxxxxx', body: { plan: 'starter' } });
  const c1 = nonceFor(db, c.uid);
  db.raw.prepare('UPDATE checkouts SET created_at = created_at - 1200000 WHERE uid = ?').run(c.uid);
  await app(env, '/v1/checkout', { ...c, install: 'install_k3_two_xxxxxxx', body: { plan: 'pack' } });
  const c2 = db.raw.prepare('SELECT session_id FROM checkouts WHERE uid = ? AND nonce != ?').get(c.uid, c1.nonce);
  await webhook(env, 'payment.succeeded', pay(c2.session_id, 'pay_K3pack', 'cus_K3a', c.email));
  const pS = pay(c1.session_id, 'pay_K3sub', 'cus_K3b', c.email); pS.subscription_id = 'sub_K3';
  sub('sub_K3', 'cus_K3b');
  await webhook(env, 'payment.succeeded', pS);
  let r = await app(env, '/v1/checkout', { ...c, body: { plan: 'starter' } });
  check('K3 a subscription on a second customer refuses a second one', r.status === 409 && r.body.error === 'ALREADY_SUBSCRIBED' && !planOf(db, 'cus_K3a'), { status: r.status, body: r.body, row: planOf(db, 'cus_K3a') });

  // K4: Link by email to an account that already follows a customer records both ids.
  const d = acct('k4');
  await app(env, '/v1/checkout', { ...d, body: { plan: 'pack' } });
  row = nonceFor(db, d.uid);
  await webhook(env, 'payment.succeeded', pay(row.session_id, 'pay_K4a', 'cus_K4a', d.email));
  dodo.payments.pay_K4b = { payment_id: 'pay_K4b', status: 'succeeded', customer: { customer_id: 'cus_K4b', email: d.email },
    metadata: {}, subscription_id: 'sub_K4b', created_at: new Date().toISOString(), total_amount: 500, currency: 'USD' };
  r = await admin(env, '/admin/link?pay=pay_K4b&email=' + encodeURIComponent(d.email), 'POST');
  const recorded = db.raw.prepare('SELECT reason, detail FROM link_problems WHERE payment_id = ?').get('pay_K4b');
  await admin(env, '/admin/dismiss?pay=pay_K4b', 'POST');
  const listed = ((await admin(env, '/admin/unlinked')).body.payments || []).find(x => x.payment === 'pay_K4b');
  check('K4 Link by email to an account with another customer shows both ids, marks the subscription, and survives Dismiss',
    r.status === 409 && /cus_K4a/.test(r.body.reason) && /cus_K4b/.test(r.body.reason) && recorded?.reason === 'second_customer' &&
    listed?.subscription === true && /another Dodo customer/.test(listed?.problem || ''), { reason: r.body.reason, recorded, listed });

  // K5: the duplicate-email refusal tells the owner to cancel a subscription too.
  dodo.payments.pay_K5 = { payment_id: 'pay_K5', status: 'succeeded', customer: { customer_id: 'cus_K5', email: 'twice@example.com' },
    metadata: {}, subscription_id: 'sub_K5', created_at: new Date().toISOString(), total_amount: 500, currency: 'USD' };
  await app(env, '/v1/account', { uid: 'g_twice_a', email: 'twice@example.com' });
  await app(env, '/v1/account', { uid: 'g_twice_b', email: 'twice@example.com' });
  r = await admin(env, '/admin/link?pay=pay_K5&email=twice@example.com', 'POST');
  check('K5 the duplicate-email refusal says to cancel the subscription too', r.status === 409 && /cancel its subscription/.test(r.body.reason), r.body);

  // K6: two endpoints at the right address, one disabled: one "keep one" problem, no "enable it".
  const host = new URL(BASE).hostname;
  const hook = (id, url, disabled = false) => ({ id, url, description: '', disabled, filter_types: [...WEBHOOK_EVENTS], created_at: '', updated_at: '', metadata: {} });
  dodo.webhooks = { status: 200, data: [hook('ep_new', `https://${host}/v1/dodo/webhook`), hook('ep_stale', `https://${host}/v1/dodo/webhook`, true)] };
  const chk = (await admin(env, '/admin/dodo-check')).body;
  const hp = chk.problems.filter(p => /webhook/i.test(p));
  check('K6 a disabled duplicate is covered by "keep one", with a step the owner can do', hp.length === 1 && /Keep one/.test(hp[0]) && /secret put DODO_WEBHOOK_SECRET/.test(hp[0]), hp);
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
