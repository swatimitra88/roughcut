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
const http = require('http');

const PORT = Number(process.argv[2]) || 8850;
const FREE = 5;
const accounts = new Map(); // uid -> { free, owned: [] }
let nextUid = 'tester';
let delayMs = 0;
const expired = new Set();

const b64u = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const mint = (uid) => `${b64u(JSON.stringify({ uid, email: `${uid}@example.com`, exp: Math.floor(Date.now() / 1000) + 3600 }))}.local-test`;
function uidOf(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  try { return JSON.parse(Buffer.from(m[1].split('.')[0], 'base64url').toString()).uid || null; } catch { return null; }
}
const acct = (uid) => { if (!accounts.has(uid)) accounts.set(uid, { free: FREE, owned: [] }); return accounts.get(uid); };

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
    videoType: 'talk', credits: 1, coveredSec: 600, model: 'local-test',
  };
}

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
  res.end(JSON.stringify(body));
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (url.pathname === '/test/next-uid') { nextUid = url.searchParams.get('uid') || nextUid; return send(res, 200, { nextUid }); }
  if (url.pathname === '/test/delay') { delayMs = Number(url.searchParams.get('ms')) || 0; return send(res, 200, { delayMs }); }
  if (url.pathname === '/test/state') return send(res, 200, Object.fromEntries(accounts));
  if (url.pathname === '/test/expire') { expired.add(url.searchParams.get('uid')); return send(res, 200, { expired: [...expired] }); }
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
      if (a.owned.includes(id)) {
        return send(res, 200, { ...analysisOf(id), fromCache: true, charged: 0, alreadyYours: true, account: summaryFor(uid) });
      }
      if (a.free < 1) return send(res, 402, { error: 'LIMIT_REACHED', needed: 1, charged: 0, account: summaryFor(uid, true) });
      a.free -= 1;
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      a.owned.push(id);
      return send(res, 200, { ...analysisOf(id), fromCache: false, charged: 1, alreadyYours: false, account: summaryFor(uid) });
    }
    default:
      return send(res, 404, { error: 'NOT_FOUND' });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`fake Roughcut server on http://localhost:${PORT}`));
