// A stand-in for the Roughcut server, for browser tests of the extension's own
// behaviour (panel, popup, library, sign-in). Credits and "already paid"
// follow the real rules closely enough for those tests; nothing here talks to
// Google, Gemini or Dodo, so a test run costs nothing.
//
//   node fake-server.js 8850
//
// Test controls (GET): /test/next-uid?uid=B   who the next Google sign-in is
//                      /test/delay?ms=9000    how long a summary takes
//                      /test/state            accounts, credits, owned videos
//                      /test/expire?uid=A     A's session is refused until A signs in again
//                      /test/length?id=V&sec=4320
//                                             the length the server "measures" for V, which
//                                             sets its price; a video without one costs 1
//                      /test/fail?id=V&code=DAILY_LIMIT
//                                             V (or * for every video, and combines) is
//                                             refused with that code until /test/fail?id=V
//                      /test/checkout-open?plan=starter
//                                             every checkout says that plan's is still open;
//                                             no plan clears it
//                      /test/credits?uid=A&free=0
//                                             A's free credits
//                      /test/calls            each analyze and synthesize that reached the
//                                             server: { path, uid, videoId, priced, charged }
const http = require('http');

const PORT = Number(process.argv[2]) || 8850;
const FREE = 5;
const accounts = new Map(); // uid -> { free, owned: [] }
let nextUid = 'tester';
let delayMs = 0;
const expired = new Set();
const lengths = new Map(); // videoId -> measured seconds
const failures = new Map(); // videoId or '*' -> error code
let checkoutOpen = null; // plan id
const calls = [];

const b64u = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const mint = (uid) => `${b64u(JSON.stringify({ uid, email: `${uid}@example.com`, exp: Math.floor(Date.now() / 1000) + 3600 }))}.local-test`;
function uidOf(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  try { return JSON.parse(Buffer.from(m[1].split('.')[0], 'base64url').toString()).uid || null; } catch { return null; }
}
const acct = (uid) => { if (!accounts.has(uid)) accounts.set(uid, { free: FREE, owned: [] }); return accounts.get(uid); };

// The real rule (worker creditsFor): one credit per started 30 minutes, a
// minute's grace, at most six.
const creditsFor = (sec) => Math.min(6, Math.max(1, Math.ceil((sec - 60) / 1800)));
const priceOf = (id) => (lengths.has(id) ? creditsFor(lengths.get(id)) : 1);

// The day's allowance lifts at the next midnight UTC, as an instant.
function nextDayStart() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

function summaryFor(uid, full = false) {
  if (!uid) return { free: FREE, freeLimit: FREE, signedIn: false, signInRequired: true, email: null, authExpired: false, accountDeleted: false, linked: false, paid: null, checkout: null };
  const a = acct(uid);
  return {
    free: a.free, freeLimit: FREE, resetsOn: '2027-01-01', signedIn: true, signInRequired: false,
    email: `${uid}@example.com`, authExpired: false, accountDeleted: false, linked: false, paid: null, checkout: null,
    ...(full ? { owned: [...a.owned].reverse() } : {}),
  };
}

function analysisOf(videoId) {
  return {
    summary: {
      takeaways: [`First point of video ${videoId}`, `Second point of video ${videoId}`],
      fullSummary: `A stand-in summary of video ${videoId}, made by the local test server.`,
    },
    chapters: [{ startSec: 0, title: 'Opening', detail: 'How it starts.' }, { startSec: 120, title: 'Middle', detail: 'The main part.' }],
    clips: [{ startSec: 30, endSec: 60, hook: 'A strong moment', caption: 'Caption', why: 'Why it works', score: 80, replayBacked: false }],
    videoType: 'talk', credits: priceOf(videoId), coveredSec: 600, model: 'local-test',
  };
}

function synthesisOf(entries) {
  return {
    overview: `A stand-in overview of ${entries.length} videos, made by the local test server.`,
    themes: [{ title: 'A shared idea', detail: 'Both videos come back to it.', sources: entries.map((_, i) => i) }],
    conflicts: [],
    gaps: ['Something neither video covers.'],
  };
}

// The refusals the real server sends for a failure it names, with the same
// status and the fields the extension reads.
function refusal(res, code, uid) {
  const account = summaryFor(uid);
  if (code === 'DAILY_LIMIT') return send(res, 429, { error: code, pool: 'free', resetsAt: nextDayStart(), charged: 0, account });
  if (code === 'VIDEO_UNAVAILABLE') return send(res, 422, { error: code, charged: 0, account });
  return send(res, code === 'CAPACITY' || code === 'IN_PROGRESS' ? 503 : 502, { error: code, charged: 0, account });
}

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
  res.end(JSON.stringify(body));
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const q = (k) => url.searchParams.get(k);
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (url.pathname === '/test/next-uid') { nextUid = q('uid') || nextUid; return send(res, 200, { nextUid }); }
  if (url.pathname === '/test/delay') { delayMs = Number(q('ms')) || 0; return send(res, 200, { delayMs }); }
  if (url.pathname === '/test/state') return send(res, 200, Object.fromEntries(accounts));
  if (url.pathname === '/test/expire') { expired.add(q('uid')); return send(res, 200, { expired: [...expired] }); }
  if (url.pathname === '/test/length') { lengths.set(q('id'), Number(q('sec')) || 0); return send(res, 200, Object.fromEntries(lengths)); }
  if (url.pathname === '/test/fail') {
    if (q('code')) failures.set(q('id') || '*', q('code'));
    else failures.delete(q('id') || '*');
    return send(res, 200, Object.fromEntries(failures));
  }
  if (url.pathname === '/test/checkout-open') { checkoutOpen = q('plan') || null; return send(res, 200, { checkoutOpen }); }
  if (url.pathname === '/test/credits') { acct(q('uid')).free = Number(q('free')) || 0; return send(res, 200, Object.fromEntries(accounts)); }
  if (url.pathname === '/test/calls') return send(res, 200, calls);
  if (url.pathname === '/') return send(res, 200, { ok: true });

  let body = {};
  try { body = JSON.parse(await new Promise((ok) => { let d = ''; req.on('data', c => { d += c; }); req.on('end', () => ok(d || '{}')); })); } catch { /* empty */ }
  const uid = uidOf(req);
  if (uid && expired.has(uid) && url.pathname !== '/v1/auth/session') {
    return send(res, 401, { error: 'SIGNIN_REQUIRED', authExpired: true, charged: 0, account: { ...summaryFor(null), authExpired: true } });
  }

  switch (url.pathname) {
    case '/v1/auth/session': {
      const who = nextUid;
      expired.delete(who);
      return send(res, 200, { token: mint(who), email: `${who}@example.com`, account: summaryFor(who, true) });
    }
    case '/v1/account':
      return send(res, 200, summaryFor(uid, true));
    case '/v1/analyze': case '/v1/summarize': case '/v1/chapters': case '/v1/clips': {
      if (!uid) return send(res, 401, { error: 'SIGNIN_REQUIRED', charged: 0, account: summaryFor(null) });
      const a = acct(uid);
      const id = String(body.videoId || '');
      const call = { path: url.pathname, uid, videoId: id, priced: body.priced ?? null, charged: 0 };
      calls.push(call);
      if (a.owned.includes(id)) {
        return send(res, 200, { ...analysisOf(id), fromCache: true, charged: 0, alreadyYours: true, account: summaryFor(uid) });
      }
      // Refused before any charge, as the real server does.
      const fail = failures.get(id) || failures.get('*');
      if (fail) return refusal(res, fail, uid);
      const needed = priceOf(id);
      // The panel showed less than this: refused, with the real price.
      if (body.priced && needed > body.priced) return send(res, 409, { error: 'PRICE_CHANGED', needed, charged: 0 });
      if (a.free < needed) return send(res, 402, { error: 'LIMIT_REACHED', needed, charged: 0, account: summaryFor(uid, true) });
      a.free -= needed;
      call.charged = needed;
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      a.owned.push(id);
      return send(res, 200, { ...analysisOf(id), fromCache: false, charged: needed, alreadyYours: false, account: summaryFor(uid) });
    }
    case '/v1/synthesize': {
      if (!uid) return send(res, 401, { error: 'SIGNIN_REQUIRED', charged: 0, account: summaryFor(null) });
      const entries = Array.isArray(body.entries) ? body.entries : [];
      if (entries.length < 2) return send(res, 400, { error: 'NEED_TWO_VIDEOS' });
      if (entries.length > 12) return send(res, 400, { error: 'TOO_MANY_VIDEOS' });
      const a = acct(uid);
      // fields: what each entry carried, so a test can prove Combine sends only
      // the title and the summary text the real server reads.
      const call = {
        path: url.pathname, uid, videoIds: entries.map(e => e && e.videoId), charged: 0,
        fields: entries.map(e => ({ entry: Object.keys(e || {}).sort(), summary: Object.keys((e && e.summary) || {}).sort() })),
      };
      calls.push(call);
      if (failures.get('*')) return refusal(res, failures.get('*'), uid);
      if (a.free < 1) return send(res, 402, { error: 'LIMIT_REACHED', needed: 1, charged: 0, account: summaryFor(uid, true) });
      a.free -= 1;
      call.charged = 1;
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      return send(res, 200, { synthesis: synthesisOf(entries), charged: 1, account: summaryFor(uid) });
    }
    case '/v1/checkout': {
      if (!uid) return send(res, 401, { error: 'AUTH_REQUIRED' });
      // A first purchase holds one checkout open; another plan waits for it.
      if (checkoutOpen && body.plan !== checkoutOpen) {
        return send(res, 409, { error: 'CHECKOUT_OPEN', plan: checkoutOpen, retryAt: new Date(Date.now() + 15 * 60000).toISOString() });
      }
      // Never a real payment page: nothing here may open Dodo.
      return send(res, 503, { error: 'BILLING_UNAVAILABLE' });
    }
    default:
      return send(res, 404, { error: 'NOT_FOUND' });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`fake Roughcut server on http://localhost:${PORT}`));
