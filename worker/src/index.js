import * as dodo from './dodo.js';
import * as auth from './auth.js';
import { DASHBOARD_HTML } from './dashboard.js';

const MODEL = 'gemini-3.7-flash';

// Google sheds load per model: in testing 3.6 and 3.8 were both returning
// "high demand" 503s while 3.7 served normally. Same price and token rate
// across all three, so falling through costs nothing and keeps the product up.
const MODEL_CHAIN = ['gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.6-flash'];
// 404 is here too: it is what a retired or misspelt model id returns, and the
// chain exists precisely so that one bad id does not take the product down.
const CAPACITY_STATUSES = new Set([429, 503, 404]);
// Video analysis of a 30-minute file takes most of a minute. Past this the
// request is treated as lost and refunded rather than left hanging.
const GEMINI_TIMEOUT_MS = 120000;
// A part of a long video gets longer: the first request for a 2h26m video
// spent over two minutes while Google fetched it, and the same request a
// minute later finished in 73 seconds. A paid read is bounded by
// READ_DEADLINE_MS instead; this bounds the admin trials, which have none.
const VIDEO_PART_TIMEOUT_MS = 180000;
// One deadline for a whole paid read, counted from the moment the request
// arrives: measuring, the parts side by side and the merge. The extension
// stops waiting at 280 seconds, and Cloudflare stops a request whose caller
// has gone, so a run still going then never reaches its refund. Stopping at
// 240 leaves time to give the credits back and say so.
const READ_DEADLINE_MS = 240000;
// The merge gets what is left of the deadline, up to this. With less than
// MERGE_MIN_MS left the parts are stitched instead, which takes no time.
const MERGE_TIMEOUT_MS = 60000;
const MERGE_MIN_MS = 10000;
// v4: analyses cached under v3 carry prices from a formula that read Gemini's
// unitemised VIDEO token count as frames and charged 2 for six-minute videos.
// v5: v4 read only the first 30 minutes of any video and priced it as if
// that were the whole video; a 2h26m documentary came back as its first half
// hour at the price of a long video.
const CACHE_VERSION = 'v5';

// Credits are the unit people buy. Every started 30 minutes of video costs one
// credit, up to six for three hours, which is as far as a video is read. A
// minute's grace keeps a 30:20 video at one credit. Every Google account gets a few free each
// calendar month (UTC). Counting them per account rather than per browser is
// what stops a reinstall from minting a fresh allowance, so nothing caps free
// use per network: that cap mostly refused real people sharing an office or a
// mobile carrier's address. The edge throttle bounds floods and DAILY_CALL_CAP
// bounds spend.
const FREE_CREDITS = 5;
const SEGMENT_SECONDS = 1800;
const PRICE_GRACE_SECONDS = 60;
const MAX_VIDEO_SECONDS = 3 * 3600;
const MAX_CREDITS = MAX_VIDEO_SECONDS / SEGMENT_SECONDS;
const creditsFor = (sec) => (Number.isFinite(sec) && sec > 0
  ? Math.min(MAX_CREDITS, Math.max(1, Math.ceil((sec - PRICE_GRACE_SECONDS) / SEGMENT_SECONDS)))
  : 1);

// A long video is read as 30-minute parts in parallel, each one Gemini call
// the size the old single call was, and the parts are then merged. Each part
// is reserved against the daily call cap like a call of its own, so the cap
// still bounds spend however long the videos people choose. A last stretch
// under five minutes rides with the part before it rather than paying for a
// call of its own.
const SHORT_TAIL_SECONDS = 300;
function segmentsFor(sec) {
  const len = Math.min(MAX_VIDEO_SECONDS, Number.isFinite(sec) && sec > 0 ? sec : SEGMENT_SECONDS);
  const out = [];
  for (let a = 0; a < len; a += SEGMENT_SECONDS) out.push([a, Math.min(len, a + SEGMENT_SECONDS)]);
  if (out.length > 1 && out[out.length - 1][1] - out[out.length - 1][0] < SHORT_TAIL_SECONDS) {
    const tail = out.pop();
    out[out.length - 1][1] = tail[1];
  }
  return out;
}

// Frames per second when only the length is wanted. Audio is what is counted,
// and frames at 0.02 add about 1.4 tokens a second, so three hours stays near
// 360k tokens, well inside what countTokens accepts.
const MEASURE_FPS = 0.02;

// A weak clip costs the user more than a missing one: they cut it, post it, and
// it flops. Below this the model's own confidence says it is not worth shipping.
const CLIP_SCORE_FLOOR = 60;

const SUMMARY_TTL = 60 * 60 * 24 * 90;
// Long enough for a three-hour video: its parts run side by side, but the
// merge follows them.
const INFLIGHT_TTL = 600;
const WAIT_TOTAL_MS = 30000;
const WAIT_STEP_MS = 1500;

// How long after an analysis is written the index is still worth consulting.
// Comfortably longer than cache propagation ever takes, short enough that a
// payload which has since expired reads as a miss instead of a 30s wait.
const ANALYSIS_FRESH_MS = 10 * 60 * 1000;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

// Frames sampled per second. At 0.2 (one frame every 5 seconds) chapters and
// clips matched the 1 fps output to within a second or two on every test
// video, including a visual editing tutorial, for 42% of the input tokens.
const VIDEO_FPS = 0.2;

// Gemini bills audio at a fixed 32 tokens per second, so an audio token count
// is the length of video it watched, to the second (checked against five
// videos of known length). That, not the length the extension claims, decides
// how many credits a video costs. countTokens still itemises audio; the
// generateContent reply from Gemini 3.7 Flash no longer does — it folds audio
// into VIDEO — so the length is measured up front, see measureDuration().
const AUDIO_TOKENS_PER_SEC = 32;

// Gemini Flash list prices, USD per million tokens, for the cost dashboard.
const priceOn = (day) => (day < '2027-01-01' ? { in: 0.75, out: 3.75 } : { in: 1.5, out: 7.5 });

// Admin-only: lets the measurement endpoints compare models without a deploy.
const TEST_MODELS = new Set(['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash']);
const pickModel = (m) => (TEST_MODELS.has(m) ? m : null);

// Timestamps are asked for as MM:SS text. Asked for plain seconds, the model
// sometimes wrote clock digits as a number — 9:23 came back as 923 — which put
// chapters minutes past the end of a 9-minute video.
const ANALYSIS_PROMPT = `Watch this video and analyze it. Return one JSON object containing all of the following.

Write every text field in English, whatever language the video is in.

All timestamps are MM:SS text measured from the start of the video, for example "04:05" for 4 minutes 5 seconds, or H:MM:SS past the first hour, for example "1:04:05". Never go past the end of the video.

SUMMARY
- takeaways: 3-5 key points, each under 20 words
- fullSummary: 100-150 words summarizing the video, plain text
- videoType: one of tutorial, lecture, interview, news, entertainment, other

CHAPTERS
- chapters: 4-8 sections covering the whole video, in order, without overlaps. Each has start and end timestamps, a title of 3-6 words naming what the section covers, and detail: one sentence on what is actually said or shown.

CLIPS
- clips: moments that would work as standalone short-form clips for TikTok, Reels or YouTube Shorts, best first. Each has start and end timestamps (aim for 20-60 seconds), hook (the opening line of the clip, under 12 words — the words that open it, not a description of it), caption (under 150 characters, no hashtags), why (one sentence on why it works standalone), and score (0-100 confidence it would perform).
  Hold a real bar. Two strong clips beat five mediocre ones, and an empty array is the right answer when nothing genuinely stands alone. Only include a clip that makes sense to someone who has not seen the rest of the video, and score honestly rather than generously.`;

const TIMED = (props, required) => ({
  type: 'array',
  items: { type: 'object', properties: props, required },
});

const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    takeaways: { type: 'array', items: { type: 'string' } },
    fullSummary: { type: 'string' },
    videoType: { type: 'string' },
    chapters: TIMED(
      { start: { type: 'string' }, end: { type: 'string' }, title: { type: 'string' }, detail: { type: 'string' } },
      ['start', 'end', 'title', 'detail']),
    clips: TIMED(
      { start: { type: 'string' }, end: { type: 'string' }, hook: { type: 'string' },
        caption: { type: 'string' }, why: { type: 'string' }, score: { type: 'number' } },
      ['start', 'end', 'hook', 'caption', 'why', 'score']),
  },
  required: ['takeaways', 'fullSummary', 'videoType', 'chapters', 'clips'],
};

// The feature routes are views over one analysis: whichever is asked for
// first pays for the video once, and the others are then cache hits.
const ANALYZE_PATHS = new Set(['/v1/analyze', '/v1/summarize', '/v1/chapters', '/v1/clips']);
const APP_PATHS = new Set([...ANALYZE_PATHS, '/v1/synthesize', '/v1/account', '/v1/checkout', '/v1/portal', '/v1/auth/session']);

// Everything that spends a credit, free or paid, needs a Google session,
// because free videos are counted per account. A token we cannot verify counts
// as no token, so a lapsed session is asked to sign in again. SIGNIN_REQUIRED
// rather than AUTH_REQUIRED, because the extension reads AUTH_REQUIRED as
// "sign in to buy".
const SIGNIN_PATHS = new Set([...ANALYZE_PATHS, '/v1/synthesize']);
// Paying needs a session too.
const AUTH_PATHS = new Set(['/v1/checkout', '/v1/portal']);
const ADMIN_PATHS = new Set(['/admin', '/admin/stats', '/admin/count', '/admin/trial', '/admin/dodo-check', '/admin/dodo-lookup',
  '/admin/unlinked', '/admin/link', '/admin/dismiss']);

const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.round(s) % 60).padStart(2, '0')}`;

// Accepts "MM:SS", "H:MM:SS" or a bare number of seconds.
function toSec(v) {
  if (typeof v === 'number') return v;
  const m = /^\s*(?:(\d+):)?(\d{1,3}):(\d{1,2})\s*$/.exec(String(v));
  if (!m || Number(m[3]) >= 60) return NaN;
  return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function hotspotSpans(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(h => h && Number.isFinite(h.startSec) && Number.isFinite(h.endSec))
    .slice(0, 5)
    .map(h => [
      Math.max(0, Math.min(MAX_VIDEO_SECONDS, Math.round(h.startSec))),
      Math.max(0, Math.min(MAX_VIDEO_SECONDS, Math.round(h.endSec))),
    ])
    .filter(([a, b]) => b > a);
}

// What a part's call is told about where it sits in the whole video. Every
// timestamp is asked for from the start of the full video; shapeAnalysis also
// accepts ones measured from the start of the part.
const hms = (s) => {
  const t = Math.round(s), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
};
function partLine([a, b], i, n) {
  if (n <= 1) return '';
  return `\n\nThis is part ${i + 1} of ${n} of a longer video. You are given only the stretch from ${hms(a)} to ${hms(b)}. Describe only that stretch: its own takeaways, a summary of it, the chapters inside it and the clips inside it. Write every timestamp measured from the start of the FULL video, as H:MM:SS, so a moment 4 minutes into this stretch is ${hms(a + 240)}.`;
}

function hotspotLine(spans) {
  if (!spans.length) return '';
  return `\n\nViewers rewatch these moments most: ${spans.map(([a, b]) => `${hms(a)}-${hms(b)}`).join(', ')}.\nTreat them as evidence of what lands. Do not force a clip around one that has no self-contained idea.`;
}

const overlaps = (clip, spans) =>
  spans.some(([a, b]) => Math.min(clip.endSec, b) - Math.max(clip.startSec, a) > 0);

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') return preflight(origin, env, ctx);

    const url = new URL(request.url);

    // Server-to-server from Dodo, so it has no extension origin. The signature
    // is its authentication.
    // A trailing slash is accepted: pasted into Dodo with one, the address
    // would otherwise 404 every delivery while looking right.
    if (url.pathname === '/v1/dodo/webhook' || url.pathname === '/v1/dodo/webhook/') {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      return handleWebhook(request, env);
    }

    if (ADMIN_PATHS.has(url.pathname)) {
      // The same per-network throttle as the app, so the admin token cannot
      // be guessed at speed.
      const ip = request.headers.get('CF-Connecting-IP');
      if (ip && !await underEdgeLimit(env, 'admin:' + ipBucket(ip))) {
        return new Response('Too many requests', { status: 429, headers: { 'Retry-After': '60' } });
      }
      return handleAdmin(request, env, url);
    }

    if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405, origin, env);
    if (!APP_PATHS.has(url.pathname)) return json({ error: 'NOT_FOUND' }, 404, origin, env);

    // Origin is a CORS control, not authentication: it stops a malicious page
    // driving a victim's browser here, but any non-browser client sets it at
    // will. Everything past this point assumes the caller is unauthenticated.
    // A refused extension ID is noted for the admin page (noteUnknownExtension).
    if (!allowedOrigin(origin, env)) {
      ctx.waitUntil(noteUnknownExtension(env, origin));
      return json({ error: 'FORBIDDEN_ORIGIN' }, 403, origin, env);
    }

    const clientIp = request.headers.get('CF-Connecting-IP');
    // Cloudflare's edge always sets this. Its absence leaves the edge throttle
    // nothing to key on, and lumping every such caller under one key would let
    // any one of them throttle all the others.
    if (!clientIp) return json({ error: 'MISSING_CLIENT_IP' }, 400, origin, env);

    // Keyed on the network, not the address: one IPv6 household holds a whole
    // /64 and could otherwise step past the throttle address by address.
    if (!await underEdgeLimit(env, ipBucket(clientIp))) {
      return json({ error: 'RATE_LIMITED', charged: 0 }, 429, origin, env, { 'Retry-After': '60' });
    }

    const body = await request.json().catch(() => null);
    if (!body) return json({ error: 'BAD_REQUEST' }, 400, origin, env);
    const { installId } = body;
    if (typeof installId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(installId)) {
      return json({ error: 'BAD_INSTALL_ID' }, 400, origin, env);
    }

    try {
      const who = await identify(env, installId, auth.bearer(request));
      if (AUTH_PATHS.has(url.pathname) && !who.uid) {
        return json({ error: who.authExpired ? 'AUTH_EXPIRED' : 'AUTH_REQUIRED' }, 401, origin, env);
      }
      // Before any handler, so a signed-out call costs no D1 ownership read and
      // no Gemini countTokens call. authExpired is at the top level because that
      // is where the extension looks before dropping a dead token, and the
      // account corrects a signedIn: true cached from a reply that landed after
      // the person signed out.
      if (SIGNIN_PATHS.has(url.pathname) && !who.uid) {
        // Asking for a sign-in that cannot succeed would send the person round a
        // Google window that never works.
        if (!auth.signInConfigured(env)) return json({ error: 'SIGNIN_UNAVAILABLE', charged: 0 }, 503, origin, env);
        return json({ error: 'SIGNIN_REQUIRED', authExpired: who.authExpired, accountDeleted: who.deleted, charged: 0, account: signedOutSummary(who) },
          401, origin, env);
      }
      switch (url.pathname) {
        case '/v1/auth/session': return await handleAuthSession(body, env, origin, who);
        case '/v1/synthesize': return await handleSynthesize(body, env, origin, who);
        case '/v1/account':    return json(await accountSummary(env, who, { full: true }), 200, origin, env);
        case '/v1/checkout':   return await handleCheckout(body, env, origin, who);
        case '/v1/portal':     return await handlePortal(env, origin, who);
        default:               return await handleAnalyze(body, env, ctx, origin, who);
      }
    } catch (err) {
      // Only reached before any charge: every handler that takes credits
      // catches its own failures and gives them back first.
      console.error(url.pathname + ' failed', err && err.message);
      return errorResponse(err, origin, env, { charged: 0 });
    }
  },

  // Gives back credits held by reads that died before they could answer,
  // retries refunds Dodo did not accept at the time, and clears out rows
  // that no longer mean anything.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(maintenance(env).catch(e => console.error('maintenance failed', e && e.message)));
  },
};

// ── Identity and credits ─────────────────────────────────────────────────────

const REFUND_REASON = 'Roughcut: returned unused credits';

// A claim older than this belongs to a request that died mid-way (a Worker
// timeout), and the video can be claimed again once the credits it recorded
// are given back (refundDeadClaims). Longer than the longest run: a read
// stops at READ_DEADLINE_MS, and the extension waits 280 seconds, after which
// Cloudflare stops the request. A shorter window let a second request for the
// same video decide the first had died and charge again.
const CLAIM_TTL_MS = 6 * 60 * 1000;

// A video Google billed us for without producing a usable answer is refused
// for a while before anyone is charged for it again. Without this, a video
// the model always declines is a loop: charge, fail, refund, repeat.
const FAIL_TTL = 6 * 60 * 60;

// How old an account's last_seen_at may get before a request rewrites it.
const ACCOUNT_SEEN_REFRESH_MS = 60 * 60 * 1000;

// The raw install id is chosen by the client and never stored. Its salted hash
// only scopes checkout bookkeeping (reusing a session, the per-browser checkout
// limit, the "didn't go through" notice) and the one-time carry-over of a
// browser's old unlocks at sign-in. Credits key on the Google account.
async function identify(env, installId, token) {
  const install = await digest(env, 'install', installId);
  let session = token ? await auth.readSession(env, token) : null;
  // A deleted account's still-valid tokens must not recreate it on the next
  // request. Treating the token as expired makes the extension drop it and
  // treat the person as signed out, which is what they asked for. It is also
  // reported as a deletion, because a lapsed session is renewed silently and
  // a deleted account must only come back through a sign-in someone chose.
  let deleted = false;
  if (session) {
    const gone = await env.DB.prepare('SELECT 1 FROM deleted_accounts WHERE uid_hash = ?')
      .bind(await sha256Hex(session.uid)).first().catch(() => null);
    if (gone) { session = null; deleted = true; }
  }
  const uid = session ? session.uid : null;

  let customer = null;
  if (uid) {
    // Kept so there is an account record to answer a deletion request against,
    // and so the address on a receipt stays current if they change it with
    // Google. Every free video and every popup open is a signed-in request
    // now, so an existing row is rewritten only when last_seen_at is over an
    // hour old or the address changed, not on every call. A missing row is
    // always inserted. A null address never counts as a change: it never
    // overwrites the stored one.
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO accounts (uid, email, created_at, last_seen_at) VALUES (?1, ?2, ?3, ?3)
       ON CONFLICT(uid) DO UPDATE SET email = COALESCE(?2, accounts.email), last_seen_at = ?3
       WHERE accounts.last_seen_at < ?4 OR (?2 IS NOT NULL AND accounts.email IS NOT ?2)`
    ).bind(uid, session.email, now, now - ACCOUNT_SEEN_REFRESH_MS).run()
      .catch(e => console.error('account upsert failed', e && e.message));
    const row = await env.DB.prepare('SELECT customer_id FROM links WHERE uid = ?').bind(uid).first();
    customer = row ? row.customer_id : null;
  }

  return {
    install,
    uid,
    email: session ? session.email : null,
    // A token that was sent but did not verify: expired, signed with a secret
    // we no longer use, or tombstoned. The caller is signed out from here on,
    // and the reply says so, so the extension drops the token and offers to
    // sign in again instead of silently showing someone a stranger's balance.
    authExpired: Boolean(token && !session),
    deleted,
    customer,
  };
}

// The raw uid, like the u: owners in unlocks and synthfail keys. Only ever
// called with a uid: without one, free:u:null would be a single allowance
// shared by everyone signed out.
const freeKey = (who) => `free:u:${who.uid}`;

// Prefixed so the two namespaces can never be confused, and so an account's
// unlocks can be found and moved as a set. Only accounts gain unlocks now (the
// router refuses signed-out analysis); i: rows predate that.
const ownerOf = (who) => (who.uid ? `u:${who.uid}` : `i:${who.install}`);

// Free credits go first because they expire at the end of the month and paid
// ones do not. A video is never split across the two.
async function charge(env, who, n, reqId, meta) {
  // The router already refuses signed-out callers; this is the backstop for a
  // route that skips it.
  if (!who.uid) return { error: 'SIGNIN_REQUIRED' };
  // The month goes with the charge: a refund belongs to the month the credits
  // came from, even when it lands after midnight on the 1st.
  if (await reserve(env, freeKey(who), FREE_CREDITS, n) !== null) return { source: 'free', n, month: monthKey() };
  if (!who.customer) return { error: 'LIMIT_REACHED' };

  const r = await dodo.debit(env, who.customer, n, `debit:${reqId}`, meta);
  const at = Date.now();
  if (r.ok) {
    if (r.balance !== null) await rememberBalance(env, who.customer, r.balance, at).catch(() => {});
    return { source: 'paid', n, balance: r.balance };
  }
  return { error: r.reason === 'insufficient' ? 'NO_CREDITS' : 'BILLING_UNAVAILABLE' };
}

// Gives credits back. A paid refund Dodo does not accept right now is queued
// and retried by the cron trigger with the same idempotency key, so it lands
// exactly once however many attempts it takes.
async function uncharge(env, who, c, n, reqId, tag) {
  if (!c || n <= 0) return;
  if (c.source === 'free') {
    await release([() => refund(env, freeKey(who), n)]);
    return;
  }
  const key = `${tag}:${reqId}`;
  const r = await dodo.credit(env, who.customer, n, key, REFUND_REASON);
  if (r.ok) {
    if (r.balance !== null) await rememberBalance(env, who.customer, r.balance).catch(() => {});
    return;
  }
  await env.DB.prepare(
    'INSERT OR IGNORE INTO pending_refunds (key, customer_id, amount, created_at) VALUES (?1, ?2, ?3, ?4)'
  ).bind(key, who.customer, n, Date.now()).run()
    .catch(e => console.error('refund queue failed', key, e && e.message));
}

// The extension's duration decides the up-front charge; what Gemini actually
// watched decides the final one. A short claim for a long video pays the
// difference afterwards, as far as the balance allows. Never throws: the
// answer has already been paid for by then and must still be delivered.
async function settle(env, who, c, actual, reqId) {
  if (!c || actual === c.n) return c;
  try {
    if (actual < c.n) {
      await uncharge(env, who, c, c.n - actual, reqId, 'adjust');
      return { ...c, n: actual, balance: null };
    }
    const extra = actual - c.n;
    if (c.source === 'free') {
      if (await reserve(env, freeKey(who), FREE_CREDITS, extra) === null) return c;
      return { ...c, n: actual };
    }
    const r = await dodo.debit(env, who.customer, extra, `extra:${reqId}`, null);
    if (!r.ok) return c;
    if (r.balance !== null) await rememberBalance(env, who.customer, r.balance).catch(() => {});
    return { ...c, n: actual, balance: r.balance };
  } catch (err) {
    console.error('settle failed', err && err.message);
    return c;
  }
}

// `at` is when Dodo reported the figure. Two overlapping runs each debit and
// each store what Dodo said; the one whose write lands last may hold the
// older, higher figure, so it only replaces a figure that is no newer.
async function rememberBalance(env, customer, n, at = Date.now()) {
  if (!customer || !Number.isFinite(n)) return;
  await env.DB.prepare(
    `INSERT INTO balances (customer_id, balance, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(customer_id) DO UPDATE SET balance = ?2, updated_at = ?3
     WHERE balances.updated_at <= ?3`
  ).bind(customer, n, at).run();
}

// Served from our own copy when it is under a minute old. A stale figure
// beats "unknown" when Dodo cannot be reached.
async function readBalance(env, customer) {
  const row = await env.DB.prepare('SELECT balance, updated_at FROM balances WHERE customer_id = ?')
    .bind(customer).first();
  if (row && Date.now() - row.updated_at < 60000) return row.balance;
  const n = await dodo.balance(env, customer);
  if (n !== null) {
    await rememberBalance(env, customer, n).catch(() => {});
    return n;
  }
  return row ? row.balance : null;
}

// What a caller with no verified session is told, by /v1/account and by the
// sign-in gate. Built without touching D1, so a signed-out popup open costs
// nothing. `free` is what every account starts the month with: it stays a
// number because the extension ignores an account without one, and the
// extension shows it as an offer, never a balance, while signedIn is false.
function signedOutSummary(who) {
  return {
    free: FREE_CREDITS,
    freeLimit: FREE_CREDITS,
    resetsOn: nextMonthStart(),
    signedIn: false,
    signInRequired: true,
    email: null,
    // The extension sent a session we could not verify: the cue to drop it
    // and offer signing in again.
    authExpired: Boolean(who.authExpired),
    // The token was refused because its account was deleted: the extension
    // must not renew it silently.
    accountDeleted: Boolean(who.deleted),
    linked: false,
    paid: null,
    checkout: null,
  };
}

async function accountSummary(env, who, { full = false, paid } = {}) {
  if (!who.uid) return signedOutSummary(who);
  // A purchase whose webhook has not arrived is looked up at Dodo while the
  // buyer is looking, so "Confirming payment" ends even when the webhook never
  // comes. A link made here is read back at once: the reply shows the plan.
  if (full && await repairForAccount(env, who)) {
    const row = await env.DB.prepare('SELECT customer_id FROM links WHERE uid = ?').bind(who.uid).first();
    if (row) who = { ...who, customer: row.customer_id };
  }
  const row = await env.DB.prepare('SELECT count FROM usage WHERE key = ?')
    .bind(`${freeKey(who)}:${monthKey()}`).first();
  const out = {
    free: Math.max(0, FREE_CREDITS - (row ? row.count : 0)),
    freeLimit: FREE_CREDITS,
    resetsOn: nextMonthStart(),
    signedIn: true,
    // Stated rather than left out: the extension merges each summary over the
    // last, so a signed-out reply's true would otherwise outlive the sign-in.
    signInRequired: false,
    email: who.email || null,
    // A uid only comes from a session that verified.
    authExpired: false,
    accountDeleted: false,
    linked: Boolean(who.customer),
    // null means "unchanged or unknown": the extension keeps its last figure
    // rather than flashing a zero at someone who has credits.
    paid: paid === undefined ? null : paid,
  };
  if (who.customer && full && paid === undefined) out.paid = await readBalance(env, who.customer);
  // A checkout Dodo reported as failed in the last half hour, so the
  // extension can say "didn't go through" instead of waiting on a payment
  // that is never coming. A later success clears it (see linkFromPayment).
  // Scoped to the account as well as the browser, so a second account on a
  // shared browser is never told about the first one's payment.
  const last = await env.DB.prepare(
    'SELECT failed_at FROM checkouts WHERE install = ?1 AND uid = ?2 ORDER BY created_at DESC LIMIT 1'
  ).bind(who.install, who.uid).first();
  // Always stated: the extension merges each summary over the last, so a
  // failure left out once a retry starts would otherwise stay on screen.
  out.checkout = last && last.failed_at && Date.now() - last.failed_at < CHECKOUT_REUSE_MS ? 'failed' : null;
  if (full && who.customer) {
    const cust = await env.DB.prepare('SELECT plan, status, renews_at FROM customers WHERE customer_id = ?')
      .bind(who.customer).first();
    out.plan = cust ? cust.plan : null;
    out.status = cust ? cust.status : null;
    out.renewsAt = cust ? cust.renews_at : null;
  }
  // Videos this account already paid for, newest first. Reopening one costs
  // nothing on any computer, so the panel offers "Open summary" there instead
  // of a price, including on a computer whose library never saw the video.
  if (full) out.owned = await ownedVideos(env, who);
  return out;
}

const OWNED_LIST_MAX = 500;
async function ownedVideos(env, who) {
  const { results } = await env.DB.prepare(
    'SELECT video_id FROM unlocks WHERE owner = ?1 AND pending = 0 ORDER BY created_at DESC LIMIT ?2'
  ).bind(ownerOf(who), OWNED_LIST_MAX).all();
  return (results || []).map(r => r.video_id);
}

// After a charge the balance is usually known from Dodo's own reply, so the
// extension can update without a second round trip. Never throws: it only
// decorates a response that has to go out regardless.
async function chargedAccount(env, who, c) {
  try {
    if (c && c.source === 'paid') {
      const paid = c.balance === null || c.balance === undefined ? await readBalance(env, who.customer) : c.balance;
      return await accountSummary(env, who, { paid });
    }
    return await accountSummary(env, who);
  } catch (err) {
    console.error('account summary failed', err && err.message);
    return null;
  }
}

// 'owned' (paid for already), 'pending' (another request from the same person
// is paying for it right now) or null.
async function ownership(env, who, videoId) {
  const owners = [ownerOf(who)];
  const { results } = await env.DB.prepare(
    `SELECT pending, created_at FROM unlocks WHERE video_id = ?1 AND owner IN (${owners.map((_, i) => `?${i + 2}`).join(',')})`
  ).bind(videoId, ...owners).all();
  const rows = results || [];
  if (rows.some(r => !r.pending)) return 'owned';
  if (rows.some(r => r.pending && Date.now() - r.created_at < CLAIM_TTL_MS)) return 'pending';
  return null;
}

// Claims the video for this person before any money moves. Exactly one of
// several overlapping requests wins the claim and pays; the others wait for
// its result instead of paying again. A dead claim is taken over only after
// what it charged has gone back: one whose refund failed still holds its
// charge, is not taken over, and waits for the cron to refund and clear it.
async function claim(env, who, videoId) {
  const now = Date.now();
  await refundDeadClaims(env, now - CLAIM_TTL_MS, { owner: ownerOf(who), videoId })
    .catch(e => console.error('dead claim refund failed', videoId, e && e.message));
  const row = await env.DB.prepare(
    `INSERT INTO unlocks (owner, video_id, credits, created_at, pending) VALUES (?1, ?2, 0, ?3, 1)
     ON CONFLICT(owner, video_id) DO UPDATE SET created_at = ?3
     WHERE unlocks.pending = 1 AND unlocks.created_at < ?4 AND unlocks.charge_req IS NULL
     RETURNING owner`
  ).bind(ownerOf(who), videoId, now, now - CLAIM_TTL_MS).first();
  return Boolean(row);
}

async function finishClaim(env, who, videoId, credits) {
  await env.DB.prepare('UPDATE unlocks SET pending = 0, credits = ?3, created_at = ?4 WHERE owner = ?1 AND video_id = ?2')
    .bind(ownerOf(who), videoId, credits, Date.now()).run();
}

// One retry: a lost write here means a paid video is charged again on its
// next open. Never throws, because the person has paid and gets the answer.
async function recordPurchase(env, who, videoId, credits) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await finishClaim(env, who, videoId, credits);
      return;
    } catch (err) {
      if (attempt === 1) console.error('PURCHASE NOT RECORDED', videoId, credits, err && err.message);
      else await new Promise(r => setTimeout(r, 250));
    }
  }
}

async function dropClaim(env, who, videoId) {
  await env.DB.prepare('DELETE FROM unlocks WHERE owner = ?1 AND video_id = ?2 AND pending = 1')
    .bind(ownerOf(who), videoId).run();
}

// The key a failed read's paid refund goes to Dodo under, whichever path
// sends it.
const refundKey = (reqId) => `refund:${reqId}`;

// Writes what this request charged onto its claim. Should the request die
// before it can answer or refund (the extension gave up, Cloudflare stopped
// it), refundDeadClaims finds the charge there and gives it back. false when
// it could not be written: then only this request can refund it.
async function noteCharge(env, who, videoId, c, reqId) {
  try {
    const r = await env.DB.prepare(
      `UPDATE unlocks SET charge_source = ?3, charge_n = ?4, charge_req = ?5, charge_month = ?6
       WHERE owner = ?1 AND video_id = ?2 AND pending = 1`
    ).bind(ownerOf(who), videoId, c.source, c.n, reqId, c.month || null).run();
    return Boolean(r && r.meta && r.meta.changes);
  } catch (err) {
    console.error('charge not noted on claim', videoId, err && err.message);
    return false;
  }
}

// A failed read's credits go back and its claim is let go. Once the charge
// is on the claim, both go through refundClaim, the same step a dead claim
// gets, so whichever gets there first refunds and the other finds nothing.
async function giveBack(env, who, videoId, c, reqId, noted) {
  if (!noted) {
    await uncharge(env, who, c, c.n, reqId, 'refund');
    await release([() => dropClaim(env, who, videoId)]);
    return;
  }
  await release([() => refundClaim(env, {
    owner: ownerOf(who), video_id: videoId, charge_req: reqId, charge_source: c.source,
    charge_n: c.n, charge_month: c.month || null, customer_id: who.customer,
  })]);
  // Paid now rather than at the next cron run, so the reply already shows
  // the balance restored.
  if (c.source === 'paid') await payRefund(env, refundKey(reqId), who.customer, c.n);
}

// Gives back what a claim was charged and deletes the claim in one batch,
// both only while the claim still holds that charge, so the refund happens
// once however many paths reach it. Free credits go back to the month they
// came from. A paid refund is queued under the key the request itself uses,
// so Dodo's idempotency stops it landing twice.
async function refundClaim(env, row) {
  const held = 'owner = ?1 AND video_id = ?2 AND pending = 1 AND charge_req = ?3';
  const keys = [row.owner, row.video_id, row.charge_req];
  const drop = env.DB.prepare(`DELETE FROM unlocks WHERE ${held}`).bind(...keys);
  let give = null;
  if (row.charge_source === 'free') {
    give = env.DB.prepare(
      `UPDATE usage SET count = MAX(0, count - ?4), updated_at = ?5
       WHERE key = ?6 AND EXISTS (SELECT 1 FROM unlocks WHERE ${held})`
    ).bind(...keys, row.charge_n, Date.now(), `free:${row.owner}:${row.charge_month}`);
  } else if (row.charge_source === 'paid' && row.customer_id) {
    give = env.DB.prepare(
      `INSERT OR IGNORE INTO pending_refunds (key, customer_id, amount, created_at)
       SELECT ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM unlocks WHERE ${held})`
    ).bind(...keys, refundKey(row.charge_req), row.customer_id, row.charge_n, Date.now());
  }
  if (!give) {
    // A paid charge always has a customer; without one there is nobody to
    // pay, and keeping the claim would only retry this every run.
    console.error('claim charge has nobody to refund', row.charge_source, row.video_id);
    await drop.run();
    return;
  }
  await env.DB.batch([give, drop]);
}

// Claims whose request died holding a charge: the charge goes back, then the
// claim goes. With `one`, only that person's claim on that video is looked at.
async function refundDeadClaims(env, before, one = null) {
  const { results } = await env.DB.prepare(
    `SELECT u.owner, u.video_id, u.charge_source, u.charge_n, u.charge_req, u.charge_month, l.customer_id
       FROM unlocks u LEFT JOIN links l ON l.uid = substr(u.owner, 3)
      WHERE u.pending = 1 AND u.charge_req IS NOT NULL AND u.created_at < ?1
      ${one ? 'AND u.owner = ?2 AND u.video_id = ?3' : ''} LIMIT 50`
  ).bind(before, ...(one ? [one.owner, one.videoId] : [])).all();
  for (const row of results || []) {
    await refundClaim(env, row).catch(e => console.error('claim refund failed', row.video_id, e && e.message));
  }
}

// One attempt at a queued paid refund, by the request that queued it or by
// the cron. Its idempotency key makes any number of attempts land once.
async function payRefund(env, key, customer, amount) {
  const r = await dodo.credit(env, customer, amount, key, REFUND_REASON);
  if (r.ok && r.balance !== null) await rememberBalance(env, customer, r.balance).catch(() => {});
  await env.DB.prepare(r.ok
    ? 'DELETE FROM pending_refunds WHERE key = ?'
    : 'UPDATE pending_refunds SET attempts = attempts + 1 WHERE key = ?').bind(key).run()
    .catch(e => console.error('refund queue update failed', key, e && e.message));
}

async function recordCredits(env, c) {
  if (!c || !c.n) return;
  const col = c.source === 'paid' ? 'paid_credits' : 'free_credits';
  await env.DB.prepare(
    `INSERT INTO daily_spend (day, calls, ${col}) VALUES (?1, 0, ?2)
     ON CONFLICT(day) DO UPDATE SET ${col} = ${col} + ?2`
  ).bind(dayKey(), c.n).run();
}

const chargeStatus = (code) =>
  code === 'BILLING_UNAVAILABLE' ? 503 : code === 'SIGNIN_REQUIRED' ? 401 : 402;

// Length of video Gemini actually watched, from its own token counts. Audio
// is billed at a fixed rate per second; frames at a fixed rate per frame.
// Length Gemini reports having watched, from a reply's own usage report. Only
// an itemised audio count is trusted: a VIDEO count with no AUDIO line beside
// it has audio folded in at an undocumented rate, and reading it as frames
// priced a six-minute video as seventeen. Replies without it give no length.
function watchedSeconds(meter) {
  if (!meter || !meter.audioTokens) return null;
  return meter.audioTokens / AUDIO_TOKENS_PER_SEC;
}

// The length a video is priced on, measured by us before anything is charged.
// countTokens is free, takes under a second, and itemises audio, so its count
// is the stretch Gemini will watch (capped at MAX_VIDEO_SECONDS). null when
// it cannot be measured; the caller then falls back to the client's figure.
// Throws VIDEO_UNAVAILABLE when Google says it cannot open the video at all,
// so a private or members-only video is refused before anyone is charged.
async function measureDuration(env, videoId) {
  let r;
  try {
    r = await countVideoTokens(videoId, MAX_VIDEO_SECONDS, env.GEMINI_API_KEY, MEASURE_FPS, MODEL);
  } catch (err) {
    console.error('duration unmeasured', videoId, err && err.message);
    return null;
  }
  // A refusal here for billing, a quota or the key is not noted on the admin
  // page. countTokens has rate limits of its own, so its 429 says nothing
  // about reading videos, and the read goes on with the client's length
  // either way. The generate call that follows notes a real outage.
  if (videoUnreadable(r) || (genericRefusal(r) && await measuringWorks(env))) {
    throw upstreamError('VIDEO_UNAVAILABLE', false);
  }
  const audio = (r.byModality || []).find(d => d && d.modality === 'AUDIO');
  if (audio && audio.tokenCount > 0) {
    await noteMeasuringWorks(env);
    return audio.tokenCount / AUDIO_TOKENS_PER_SEC;
  }
  console.error('duration unmeasured', videoId, JSON.stringify(r.byModality || r.error || null), r.message || '');
  return null;
}

// Google's own words when it cannot open a video (private, members-only,
// removed), as opposed to a request it found malformed: both come back as
// HTTP 400, and only the first may refuse the person. A field path such as
// video_metadata does not count as naming the video, so a request we built
// wrong keeps today's path. /admin/count shows the message and this verdict,
// to check the wording against a real private video after deploy.
const NAMES_VIDEO_RE = /\b(video|youtube|url|uri)\b/i;
const CANNOT_READ_RE = /\b(not available|unavailable|private|not accessible|inaccessible|not found|cannot|can't|could not|couldn't|unable|failed to|not supported|unsupported)\b/i;
const videoUnreadable = (r) => Boolean(r && r.error === 400 && r.message
  && NAMES_VIDEO_RE.test(r.message) && CANNOT_READ_RE.test(r.message) && !/\bmime\b/i.test(r.message));

// What Google actually answers for a removed, private or members-only video:
// a bare "Request contains an invalid argument." (checked on 13 Dec 2026). A
// request we built wrong would say the same for every video, so it counts as
// "this video" only while other videos are still being measured: the last
// success is kept for a few hours, written at most every 10 minutes.
const genericRefusal = (r) => Boolean(r && r.error === 400 && /invalid argument/i.test(r.message || ''));
const MEASURE_OK_KEY = 'health:measure-ok';
const MEASURE_OK_FOR_MS = 6 * 60 * 60 * 1000;
let measureOkNotedAt = 0;
async function noteMeasuringWorks(env) {
  if (Date.now() - measureOkNotedAt < 10 * 60 * 1000) return;
  measureOkNotedAt = Date.now();
  await env.CACHE.put(MEASURE_OK_KEY, String(Date.now()), { expirationTtl: 86400 }).catch(() => {});
}
async function measuringWorks(env) {
  const at = Number(await env.CACHE.get(MEASURE_OK_KEY).catch(() => null));
  return Boolean(at) && Date.now() - at < MEASURE_OK_FOR_MS;
}

// ── Analysis ─────────────────────────────────────────────────────────────────

async function handleAnalyze(body, env, ctx, origin, who) {
  const deadline = Date.now() + READ_DEADLINE_MS;
  const { videoId } = body;

  // The client never supplies the URL we fetch. It supplies an ID we validate,
  // and we build the URL ourselves — otherwise this endpoint becomes a way to
  // spend our Gemini quota on arbitrary media.
  if (typeof videoId !== 'string' || !VIDEO_ID_RE.test(videoId)) {
    return json({ error: 'BAD_VIDEO_ID' }, 400, origin, env);
  }
  const hint = Number(body.durationSec);
  const hintSec = Number.isFinite(hint) && hint > 0 ? Math.min(hint, 86400) : null;
  // The credits the panel showed at the press, when it sent them. More than
  // that is never charged unseen: the price goes back to be pressed for.
  const shown = Number(body.priced);
  const pricedAt = Number.isInteger(shown) && shown > 0 ? shown : null;

  // Replay data is public and identical for every viewer of a video, so
  // whichever request arrives first supplies it and the result is shared.
  const spans = hotspotSpans(body.hotspots);
  const cacheKey = `analyze:${CACHE_VERSION}:${MODEL}:f${VIDEO_FPS}:${videoId}`;
  const inflightKey = `inflight:${cacheKey}`;
  const failKey = `fail:${cacheKey}`;

  let [cached, ownedNow, failed] = await Promise.all([
    env.CACHE.get(cacheKey, 'json'),
    ownership(env, who, videoId),
    env.CACHE.get(failKey),
  ]);
  let owned = ownedNow;
  // An analysis stored without a measured price came from a read whose length
  // nobody could confirm (and so may cover only part of the video). It is
  // never served to anyone: the video is measured and read again.
  if (cached && !cached.credits) cached = null;

  // A video someone already paid for costs nothing to reopen.
  if (owned === 'owned' && cached) {
    ctx.waitUntil(bumpHit(env).catch(e => console.error('hit counter failed', e && e.message)));
    return json({ ...cached, fromCache: true, charged: 0, alreadyYours: true, account: await chargedAccount(env, who, null) }, 200, origin, env);
  }
  if (owned === 'pending') {
    const joined = await joinPending(env, who, videoId, cacheKey, origin);
    if (joined !== 'gone') return joined;
    const failedSince = await env.CACHE.get(failKey);
    if (failedSince) return json({ error: failedSince, charged: 0, account: await chargedAccount(env, who, null) }, 502, origin, env);
    owned = null;
  }
  if (failed && !cached) {
    return json({ error: failed, charged: 0, account: await chargedAccount(env, who, null) }, 502, origin, env);
  }

  // A cached video still costs credits: the price is per video, whether or
  // not someone else happened to open it first.
  const reqId = crypto.randomUUID();
  // The price rests on a length we measure, never one the client sent: the
  // client's figure paints the cost line and stands in only when measuring
  // fails. Skipped when the cache already holds a measured price.
  const measuredSec = cached && cached.credits ? null : await measureDuration(env, videoId);
  let c = null;
  let noted = false;
  if (owned !== 'owned') {
    if (!await claim(env, who, videoId)) {
      const joined = await joinPending(env, who, videoId, cacheKey, origin);
      if (joined !== 'gone') return joined;
      // The request we waited on let go without an answer. If Gemini failed
      // it in a way that is remembered, that is this request's answer too;
      // otherwise take the claim and run it.
      const failedSince = await env.CACHE.get(failKey);
      if (failedSince) return json({ error: failedSince, charged: 0, account: await chargedAccount(env, who, null) }, 502, origin, env);
      if (!await claim(env, who, videoId)) return json({ error: 'IN_PROGRESS', charged: 0 }, 503, origin, env, { 'Retry-After': '20' });
    }
    const needed = cached && cached.credits ? cached.credits : creditsFor(measuredSec ?? hintSec);
    // The panel showed less than this video costs (its player still
    // reported an ad's length, say). Refused before any money moves, with
    // the real price for the panel to show and wait on a press for.
    if (pricedAt !== null && needed > pricedAt) {
      await release([() => dropClaim(env, who, videoId)]);
      return json({ error: 'PRICE_CHANGED', needed, charged: 0 }, 409, origin, env);
    }
    try {
      c = await charge(env, who, needed, reqId, { video: videoId });
    } catch (err) {
      await release([() => dropClaim(env, who, videoId)]);
      throw err;
    }
    if (c.error) {
      await release([() => dropClaim(env, who, videoId)]);
      return json({ error: c.error, needed, charged: 0, account: await accountSummary(env, who, { full: true }) },
        chargeStatus(c.error), origin, env);
    }
    noted = await noteCharge(env, who, videoId, c, reqId);
  }

  // From here every exit either delivers the answer or gives the credit back.
  let outcome;
  try {
    outcome = await produce(env, ctx, {
      videoId, cacheKey, inflightKey, failKey, spans, hintSec, cached, measuredSec, deadline,
      // A customer's call draws on the paid budget even when it spends a
      // free credit, so free-tier traffic can never lock a paying customer out.
      pool: who.customer ? 'paid' : (c ? c.source : 'free'),
    });
  } catch (err) {
    if (c) await giveBack(env, who, videoId, c, reqId, noted);
    console.error('analyze failed', videoId, err && err.message);
    return errorResponse(err, origin, env, { charged: 0, account: await chargedAccount(env, who, null) });
  }

  const credits = outcome.stored.credits || creditsFor(hintSec);
  const final = await settle(env, who, c, credits, reqId);
  // The record that this account owns the video, and what lets a request
  // waiting on this one hand the answer over. It is the purchase itself, so
  // it is written before the reply rather than left to background bookkeeping.
  if (c) await recordPurchase(env, who, videoId, final ? final.n : 0);
  ctx.waitUntil(Promise.all([
    recordCredits(env, final),
    outcome.fromCache ? bumpHit(env) : null,
  ]).catch(e => console.error('result bookkeeping failed', e && e.message)));

  return json({
    ...outcome.stored,
    fromCache: outcome.fromCache,
    charged: final ? final.n : 0,
    // Paid for before, but the stored copy had expired, so it was read again
    // at our cost: still free to them.
    alreadyYours: owned === 'owned',
    account: await chargedAccount(env, who, final),
  }, 200, origin, env);
}

// Returns { stored, fromCache } or throws. Shared by first-time and repeat
// requests; knows nothing about who is paying.
async function produce(env, ctx, o) {
  if (o.cached) return { stored: o.cached, fromCache: true };

  // Single-flight. Without it, every concurrent viewer of one newly-popular
  // video is a separate Gemini call for the same analysis. KV is eventually
  // consistent, so this narrows the herd rather than eliminating it.
  if (await env.CACHE.get(o.inflightKey)) {
    const settled = await waitForCache(env, o.cacheKey);
    if (settled) return { stored: settled, fromCache: true };
    throw upstreamError('IN_PROGRESS', false);
  }
  // The cache said nothing and nobody is mid-flight, but cache reads are
  // eventually consistent: a request arriving just behind the one that
  // produced this video sees exactly that, and would pay for an answer that
  // already exists. The index is strongly consistent, so it decides whether
  // the answer exists and the cache only has to catch up.
  if (await analysisRecorded(env, o.cacheKey)) {
    const settled = await waitForCache(env, o.cacheKey);
    if (settled) return { stored: settled, fromCache: true };
    // Recorded but still unreadable: analysing again costs a cent, and
    // refusing costs the person in front of us their video.
    console.error('analysis recorded but payload unreadable', o.cacheKey);
  }

  // KV allows one write per key per second; losing that race only means a
  // duplicate call, so it must not fail the request.
  await env.CACHE.put(o.inflightKey, '1', { expirationTtl: INFLIGHT_TTL })
    .catch(e => console.error('inflight mark failed', e && e.message));

  try {
    const day = dayKey();
    const parts = segmentsFor(o.measuredSec ?? o.hintSec);
    // Each part is a call against the daily cap. Reserved up front so a long
    // video either gets every part or none, never a summary of half of it.
    let reserved = 0;
    let cap = true;
    for (; reserved < parts.length; reserved++) {
      cap = await reserveDaily(env, day, o.pool);
      if (cap === 'unset') console.error('daily cap missing or unusable — refusing to spend');
      if (cap !== true) break;
    }
    if (reserved < parts.length) {
      await release(Array.from({ length: reserved }, () => () => refundDaily(env, day, o.pool)));
      throw dailyRefusal(cap, o.pool);
    }

    const url = `https://www.youtube.com/watch?v=${o.videoId}`;
    const meters = parts.map(() => ({ in: 0, out: 0 }));
    // Stops every part still running when the read's time is up. They are
    // then refunded like any other failure, as TIMEOUT.
    const stop = AbortSignal.timeout(Math.max(1, o.deadline - Date.now()));
    const settled = await Promise.allSettled(parts.map((win, i) => {
      const spans = o.spans.filter(([a, b]) => b > win[0] && a < win[1]);
      const extra = partLine(win, i, parts.length) + hotspotLine(spans);
      return callGemini(url, env, extra, spans, meters[i], VIDEO_FPS, null,
        parts.length === 1 ? o.measuredSec : null, win, stop);
    }));
    const meter = sumMeters(meters);
    const failed = settled.filter(r => r.status === 'rejected').map(r => r.reason);
    if (failed.length) {
      // Every part is answered or the whole video is refunded: half a video
      // presented as the whole is what this replaced.
      ctx.waitUntil(recordTokens(env, day, meter).catch(() => {}));
      const unbilled = failed.filter(e => !e.billed).length;
      if (unbilled) await release(Array.from({ length: unbilled }, () => () => refundDaily(env, day, o.pool)));
      const err = failed.find(e => e.billed) || failed[0];
      if (err.billed) ctx.waitUntil(env.CACHE.put(o.failKey, clientCode(err.message), { expirationTtl: FAIL_TTL }).catch(() => {}));
      throw err;
    }
    const result = await mergeParts(settled.map(r => r.value), parts, env, meter, o.deadline);
    ctx.waitUntil(recordTokens(env, day, meter).catch(e => console.error('token record failed', e && e.message)));

    // A price is only stored when it came from our measurement or Gemini's
    // own count. A length the extension reported is never shared with the
    // next viewer.
    const seconds = o.measuredSec || watchedSeconds(meter);
    const stored = {
      ...result,
      durationSec: seconds ? Math.round(seconds) : (o.hintSec ? Math.round(o.hintSec) : null),
      credits: seconds ? creditsFor(seconds) : null,
      // How far the video was read. Shorter than the video only past three
      // hours; the extension says so rather than passing it off as the whole.
      coveredSec: Math.round(parts[parts.length - 1][1]),
    };
    // Awaited rather than deferred: the next request for this video decides
    // whether to pay Gemini by reading these, so they have to be written
    // before this one answers. Neither may throw — a bookkeeping failure
    // costs a repeat analysis, and must never lose an answer already paid for.
    // Shared only with a measured price. When the length could not be
    // measured the parts followed the extension's figure, which may be short
    // or wrong; that answer goes to this requester alone, never to the next.
    if (stored.credits) {
      await env.CACHE.put(o.cacheKey, JSON.stringify(stored), { expirationTtl: SUMMARY_TTL })
        .catch(e => console.error('cache write failed', e && e.message));
      await recordAnalysis(env, o.cacheKey);
    } else {
      console.error('length unmeasured: analysis not shared', o.videoId);
    }
    return { stored, fromCache: false };
  } finally {
    ctx.waitUntil(env.CACHE.delete(o.inflightKey).catch(() => {}));
  }
}

// Another request from the same person is already paying for this video:
// wait for its answer rather than pay again. If that request lets go of the
// claim without answering — refused for credits, failed, refunded — nothing
// is coming, and 'gone' tells the caller to take the claim itself instead of
// leaving the person watching a spinner for a run that ended seconds ago.
async function joinPending(env, who, videoId, cacheKey, origin) {
  const deadline = Date.now() + WAIT_TOTAL_MS;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, WAIT_STEP_MS));
    // The claim lives in D1, which is strongly consistent where the cache is
    // not, and it decides: the answer is handed over only once the request
    // holding the claim has paid ('owned'). Another account's earlier read can
    // put this video in the cache while that request is still being refused
    // for want of credits, so the cache alone proves nothing. No row at all
    // means the claim was dropped; 'owned' with nothing readable yet means the
    // cache is catching up, so keep waiting.
    const state = await ownership(env, who, videoId);
    if (state === null) return 'gone';
    if (state !== 'owned') continue;
    const settled = await env.CACHE.get(cacheKey, 'json');
    if (settled) {
      return json({ ...settled, fromCache: true, charged: 0, account: await chargedAccount(env, who, null) }, 200, origin, env);
    }
  }
  return json({ error: 'IN_PROGRESS', charged: 0 }, 503, origin, env, { 'Retry-After': '20' });
}

// Neither of these may fail a request. Falling back to paying for a repeat
// analysis is the safe direction; refusing to answer is not.
async function recordAnalysis(env, cacheKey) {
  try {
    await env.DB.prepare(
      'INSERT INTO analyses (cache_key, created_at) VALUES (?, ?) ' +
      'ON CONFLICT(cache_key) DO UPDATE SET created_at = excluded.created_at'
    ).bind(cacheKey, Date.now()).run();
  } catch (e) {
    console.error('analysis index write failed', e && e.message);
  }
}

async function analysisRecorded(env, cacheKey) {
  try {
    const row = await env.DB.prepare(
      'SELECT 1 AS hit FROM analyses WHERE cache_key = ? AND created_at > ?'
    ).bind(cacheKey, Date.now() - ANALYSIS_FRESH_MS).first();
    return !!row;
  } catch (e) {
    console.error('analysis index read failed', e && e.message);
    return false;
  }
}

async function waitForCache(env, cacheKey) {
  const deadline = Date.now() + WAIT_TOTAL_MS;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, WAIT_STEP_MS));
    const hit = await env.CACHE.get(cacheKey, 'json');
    if (hit) return hit;
  }
  return null;
}

// ── Synthesis ────────────────────────────────────────────────────────────────

// A paid customer's failed syntheses are refunded, but only a few a day: the
// input is theirs, so a prompt built to fail would otherwise be a free loop
// on our Gemini bill.
const SYNTH_FAIL_REFUNDS_PER_DAY = 3;

// Text-only, so no video is processed. It is still a paid model call, so it
// costs one credit.
async function handleSynthesize(body, env, origin, who) {
  const { entries } = body;
  if (!Array.isArray(entries) || entries.length < 2) return json({ error: 'NEED_TWO_VIDEOS' }, 400, origin, env);
  if (entries.length > 12) return json({ error: 'TOO_MANY_VIDEOS' }, 400, origin, env);

  // Every field is truncated and re-serialised here, so the prompt shape is
  // ours no matter what the client sent.
  const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
  const sources = entries.map((e, i) => {
    const tk = Array.isArray(e?.summary?.takeaways) ? e.summary.takeaways.slice(0, 6) : [];
    return [
      `[${i}] ${clip(e?.title, 160)}`,
      ...tk.map(t => `  - ${clip(t, 200)}`),
      `  Summary: ${clip(e?.summary?.fullSummary, 1200)}`,
    ].join('\n');
  }).join('\n\n');

  const failKey = `sfail:${await digest(env, 'synth', sources)}`;
  if (await env.CACHE.get(failKey)) return json({ error: 'MODEL_DECLINED', charged: 0 }, 502, origin, env);

  const reqId = crypto.randomUUID();
  const c = await charge(env, who, 1, reqId, { kind: 'synthesis' });
  if (c.error) {
    return json({ error: c.error, needed: 1, charged: 0, account: await accountSummary(env, who, { full: true }) },
      chargeStatus(c.error), origin, env);
  }

  const day = dayKey();
  const meter = { in: 0, out: 0 };
  let billed = false;
  try {
    const pool = who.customer ? 'paid' : c.source;
    const cap = await reserveDaily(env, day, pool);
    if (cap !== true) throw dailyRefusal(cap, pool);
    let out;
    try {
      out = await callGeminiText(SYNTH_PROMPT(entries.length) + '\n\nSOURCES:\n' + sources, env, meter);
    } catch (err) {
      billed = Boolean(err.billed);
      if (billed) await env.CACHE.put(failKey, '1', { expirationTtl: FAIL_TTL }).catch(() => {});
      else await release([() => refundDaily(env, day, pool)]);
      throw err;
    }
    await Promise.all([recordTokens(env, day, meter), recordCredits(env, c)])
      .catch(e => console.error('synthesis bookkeeping failed', e && e.message));
    return json({ synthesis: out, charged: 1, account: await chargedAccount(env, who, c) }, 200, origin, env);
  } catch (err) {
    if (billed) await recordTokens(env, day, meter).catch(() => {});
    const refundable = !billed
      || await reserve(env, `synthfail:${ownerOf(who)}:${day}`, SYNTH_FAIL_REFUNDS_PER_DAY, 1).catch(() => null) !== null;
    if (refundable) await uncharge(env, who, c, 1, reqId, 'refund');
    else await recordCredits(env, c).catch(() => {});
    console.error('synthesis failed', err && err.message);
    return errorResponse(err, origin, env, { charged: refundable ? 0 : 1, account: await chargedAccount(env, who, null) });
  }
}

const SYNTH_PROMPT = (n) => `You are given summaries of ${n} videos someone collected while learning a topic. Build the consolidated picture across all of them.

Return JSON with:
- overview: 120-180 words describing what someone who watched all of these would now understand. Write the synthesis itself, not a description of the sources.
- themes: 3-6 ideas recurring across MULTIPLE videos. Each needs a title (under 8 words), a detail sentence, and sources as the [index] numbers it draws on. Only include an idea at least two sources support.
- conflicts: places where sources genuinely disagree. Give the topic, what the disagreement is, and source indexes. Empty array if they broadly agree — do not manufacture conflict.
- gaps: 2-4 things a learner would still be missing.`;

const SYNTH_SCHEMA = {
  type: 'object',
  properties: {
    overview: { type: 'string' },
    themes: { type: 'array', items: { type: 'object',
      properties: { title: { type: 'string' }, detail: { type: 'string' }, sources: { type: 'array', items: { type: 'number' } } },
      required: ['title', 'detail', 'sources'] } },
    conflicts: { type: 'array', items: { type: 'object',
      properties: { topic: { type: 'string' }, detail: { type: 'string' }, sources: { type: 'array', items: { type: 'number' } } },
      required: ['topic', 'detail', 'sources'] } },
    gaps: { type: 'array', items: { type: 'string' } },
  },
  required: ['overview', 'themes', 'conflicts', 'gaps'],
};

// ── Payments ─────────────────────────────────────────────────────────────────

const CHECKOUT_REUSE_MS = 30 * 60 * 1000;
const CHECKOUTS_PER_INSTALL_PER_DAY = 10;
const FIRST_CHECKOUT_HOLD_MS = 15 * 60 * 1000;

async function handleCheckout(body, env, origin, who) {
  const plan = String(body.plan || '');
  // Own keys only: a name like "constructor" must not find something on the
  // object's prototype and reach Dodo.
  const catalogue = dodo.plans(env);
  const productId = Object.prototype.hasOwnProperty.call(catalogue, plan) ? catalogue[plan] : null;
  if (!productId) return json({ error: 'BAD_PLAN' }, 400, origin, env);

  // A second subscription would bill them twice. Changing plan happens in
  // Dodo's customer portal, where they see the price before confirming.
  if (who.customer && !dodo.ONE_TIME_PLANS.has(plan)) {
    const cust = await env.DB.prepare('SELECT status FROM customers WHERE customer_id = ?').bind(who.customer).first();
    if (cust && LIVE_PLAN.includes(cust.status)) {
      return json({ error: 'ALREADY_SUBSCRIBED' }, 409, origin, env);
    }
    // No live plan on record, yet this customer may have bought one whose
    // subscription events never arrived (why the backup check linked it).
    // Dodo's own record decides before a second subscription opens.
    const status = await syncPlan(env, who.customer, who.uid);
    if (status === 'unavailable') return json({ error: 'BILLING_UNAVAILABLE' }, 503, origin, env);
    if (status && [...LIVE_PLAN, 'pending'].includes(status)) {
      return json({ error: 'ALREADY_SUBSCRIBED' }, 409, origin, env);
    }
  }

  // Clicking the same plan again reopens the same checkout instead of
  // creating another one: every new session is a call on our Dodo key. Scoped
  // to the account as well as the browser — the stored row's uid is who the
  // payment will be credited to, so a second account signing in inside the
  // window must never be handed the first account's checkout.
  const now = Date.now();
  const recent = await env.DB.prepare(
    `SELECT url FROM checkouts WHERE install = ?1 AND plan = ?2 AND uid = ?4 AND url IS NOT NULL AND failed_at IS NULL
     AND created_at > ?3 ORDER BY created_at DESC LIMIT 1`
  ).bind(who.install, plan, now - CHECKOUT_REUSE_MS, who.uid).first();
  if (recent) return json({ url: recent.url }, 200, origin, env);

  // Someone with no Dodo customer yet gets a brand-new one per checkout. Two
  // first purchases open side by side would make two customers, and the
  // account can follow only one, so the other one's credits would be lost to
  // it. Until the open one is paid or a quarter of an hour has passed, a
  // different plan waits.
  // The reply names the open plan, which a click reopens, and when the hold
  // ends: the newest open checkout's, as it is the last to lift.
  if (!who.customer) {
    const open = await env.DB.prepare(
      `SELECT plan, created_at FROM checkouts WHERE uid = ?1 AND plan != ?2 AND failed_at IS NULL AND url IS NOT NULL
       AND created_at > ?3 ORDER BY created_at DESC LIMIT 1`
    ).bind(who.uid, plan, now - FIRST_CHECKOUT_HOLD_MS).first();
    if (open) {
      const until = open.created_at + FIRST_CHECKOUT_HOLD_MS;
      return json({ error: 'CHECKOUT_OPEN', plan: open.plan, retryAt: new Date(until).toISOString() }, 409, origin, env,
        { 'Retry-After': String(Math.max(1, Math.ceil((until - now) / 1000))) });
    }
  }

  // Per browser and per account: the install id is the client's to choose,
  // and every open checkout is one the backup check asks Dodo about.
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM checkouts WHERE install = ?1 AND created_at > ?2')
    .bind(who.install, now - 86400000).first();
  const byAccount = await env.DB.prepare('SELECT COUNT(*) AS n FROM checkouts WHERE uid = ?1 AND created_at > ?2')
    .bind(who.uid, now - 86400000).first();
  if ((count && count.n >= CHECKOUTS_PER_INSTALL_PER_DAY) || (byAccount && byAccount.n >= CHECKOUTS_PER_INSTALL_PER_DAY)) {
    return json({ error: 'RATE_LIMITED' }, 429, origin, env, { 'Retry-After': '3600' });
  }

  const nonce = crypto.randomUUID().replace(/-/g, '');
  const session = await dodo.createCheckout(env, { productId, nonce, customerId: who.customer, email: who.email, plan });
  if (!session) return json({ error: 'BILLING_UNAVAILABLE' }, 503, origin, env);
  await env.DB.prepare(
    'INSERT INTO checkouts (nonce, install, uid, plan, created_at, session_id, url) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
  ).bind(nonce, who.install, who.uid, plan, now, session.sessionId, session.url).run();
  return json({ url: session.url }, 200, origin, env);
}

async function handlePortal(env, origin, who) {
  if (!who.customer) return json({ error: 'NOT_LINKED' }, 404, origin, env);
  const url = await dodo.portalLink(env, who.customer);
  if (!url) return json({ error: 'BILLING_UNAVAILABLE' }, 503, origin, env);
  return json({ url }, 200, origin, env);
}

// Completes Google sign-in. The extension did the browser half and has an
// authorization code; the exchange and every check that decides whose account
// this is happen here, because the extension cannot be trusted with either.
async function handleAuthSession(body, env, origin, who) {
  const r = await auth.completeSignIn(env, {
    code: typeof body.code === 'string' ? body.code : '',
    codeVerifier: typeof body.codeVerifier === 'string' ? body.codeVerifier : '',
    redirectUri: typeof body.redirectUri === 'string' ? body.redirectUri : '',
  });
  if (r.error) return json({ error: r.error }, r.error === 'SIGNIN_UNAVAILABLE' ? 503 : 400, origin, env);

  // A fresh Google sign-in lifts a deletion tombstone: it exists to kill the
  // tokens minted before the deletion, not to bar the person from coming back.
  // Logged rather than fatal so a missing table cannot take sign-in down.
  await env.DB.prepare('DELETE FROM deleted_accounts WHERE uid_hash = ?').bind(await sha256Hex(r.uid)).run()
    .catch(e => console.error('tombstone lift failed', e && e.message));

  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO accounts (uid, email, created_at, last_seen_at) VALUES (?1, ?2, ?3, ?3)
     ON CONFLICT(uid) DO UPDATE SET email = COALESCE(?2, accounts.email), last_seen_at = ?3`
  ).bind(r.uid, r.email, now).run();

  // Videos this browser unlocked back when free videos needed no sign-in move
  // to the first account that signs in here, once, and then travel with it.
  // Moved, not copied: copies went to every later account on a shared browser,
  // showing each what the first one had unlocked. The source is named as the
  // install, never ownerOf(who): someone already signed in as one account who
  // signs in as another must not hand the first account's unlocks over.
  // Nothing creates install-owned unlocks any more, and migrations/0008 clears
  // the old ones, so this only finds rows in a database that predates it. One
  // batch, so the copy and the delete land together or not at all.
  const signed = { ...who, uid: r.uid };
  const legacyOwner = `i:${who.install}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO unlocks (owner, video_id, credits, created_at, pending)
       SELECT ?1, video_id, credits, created_at, pending FROM unlocks WHERE owner = ?2 AND pending = 0`
    ).bind(ownerOf(signed), legacyOwner),
    env.DB.prepare('DELETE FROM unlocks WHERE owner = ?1 AND pending = 0').bind(legacyOwner),
  ]).catch(e => console.error('unlock carry-over failed', e && e.message));

  const token = await auth.mintSession(env, r.uid, r.email);
  const link_ = await env.DB.prepare('SELECT customer_id FROM links WHERE uid = ?').bind(r.uid).first();
  const full = { ...signed, email: r.email, customer: link_ ? link_.customer_id : null, authExpired: false };
  return json({ token, email: r.email, account: await accountSummary(env, full, { full: true }) }, 200, origin, env);
}

// customer_id is UNIQUE, so a second account cannot be pointed at a customer
// that already belongs to someone: that would be two people spending one
// balance, which Dodo gives no way to separate again.
async function link(env, uid, customerId, source) {
  // Purchases after the first reuse the linked customer, so a different one
  // here means two first purchases completed side by side. Moving the link
  // would strand the first customer's credits; keeping it strands the
  // second's. Neither is decided silently: the link stays, the purchase is
  // recorded against the account, and stats count it for the operator.
  const prior = await env.DB.prepare('SELECT customer_id FROM links WHERE uid = ?').bind(uid).first();
  if (prior && prior.customer_id !== customerId) {
    console.error('second Dodo customer for one account: needs merging', uid, prior.customer_id, customerId);
    return 'second_customer';
  }
  await env.DB.prepare(
    `INSERT INTO links (uid, customer_id, source, created_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(uid) DO UPDATE SET customer_id = ?2, source = ?3, created_at = ?4`
  ).bind(uid, customerId, source, Date.now()).run();
  return 'linked';
}

// Dodo retries anything that is not a 2xx, and may deliver an event more than
// once or out of order. Every write below is an upsert keyed on Dodo's own ids,
// so replaying an event changes nothing.
async function handleWebhook(request, env) {
  const raw = await request.text();
  if (!await dodo.verifyWebhook(env.DODO_WEBHOOK_SECRET, request.headers, raw)) {
    console.error('webhook signature rejected');
    return new Response('invalid signature', { status: 401 });
  }

  let evt;
  try { evt = JSON.parse(raw); } catch { return new Response('bad json', { status: 400 }); }
  const type = String(evt.type || '');
  // Signed with our secret but for another business: a test endpoint's
  // secret pasted into live, or the other way round. Refused rather than
  // answered 200, so Dodo's log shows the delivery as failed and keeps
  // retrying (about a day), and "Recover failed messages" can send it again
  // once the setting is fixed. Noted for the admin page too. No ids in the
  // reply: Dodo shows it in its log.
  if (evt.business_id !== env.DODO_BUSINESS_ID) {
    console.error('webhook for another Dodo business refused', type);
    await noteOps(env, 'webhook_other_business', type);
    return new Response('wrong business', { status: 409 });
  }

  const d = evt.data || {};
  const customerId = d.customer && d.customer.customer_id;
  console.log('webhook', type, d.payment_id || d.subscription_id || '', d.status || '');
  // When the last webhook arrived is the owner's first sign the pipe works.
  await noteOps(env, 'webhook_ok', type);

  if (type.startsWith('subscription.') && customerId && d.subscription_id) {
    await recordSubscription(env, customerId, d);
    if (type === 'subscription.failed' || d.status === 'failed') await markCheckoutFailed(env, d.metadata);
  } else if (type === 'payment.succeeded' && (!d.status || d.status === 'succeeded')) {
    if (!customerId) await linkProblem(env, d.payment_id, 'no_customer');
    else if (await linkFromPayment(env, d, customerId, 'webhook') === 'unavailable') {
      return new Response('upstream unavailable, retry', { status: 503 });
    }
  } else if (type === 'payment.failed') {
    await markCheckoutFailed(env, d.metadata);
  }

  return new Response('ok');
}

// Links an account to a buyer only when the payment went through the exact
// checkout session this Worker opened for that account. Dodo's plain payment
// links accept metadata in the URL, so a nonce on its own proves nothing.
// `d` is a payment: a webhook's data, or the same record read from Dodo by
// the backup check or the admin page. Returns 'linked', 'unavailable' (ask
// again later), 'already_linked' (a renewal, or a second delivery), or the
// reason it was refused, which is also kept for the admin page.
async function linkFromPayment(env, d, customerId, source) {
  const nonce = d.metadata && d.metadata.rc;
  const tagged = typeof nonce === 'string' && /^[a-f0-9]{32}$/.test(nonce);
  const row = tagged
    ? await env.DB.prepare('SELECT install, uid, session_id FROM checkouts WHERE nonce = ?').bind(nonce).first()
    : null;
  if (!row) {
    // This payment was handled before: by an earlier delivery, by the backup
    // check, or as a second customer. Its outcome stands; a webhook arriving
    // after the backup check linked it shows the webhook works after all.
    const done = d.payment_id
      ? await env.DB.prepare('SELECT 1 FROM purchases WHERE payment_id = ?').bind(d.payment_id).first()
      : null;
    if (await customerLinked(env, customerId)) {
      if (done && source === 'webhook') await noteOps(env, 'purchase_linked', 'webhook');
      // Renewals and plan changes carry no open checkout either: the first
      // purchase used it up. A buyer some account already follows needs nothing.
      return 'already_linked';
    }
    if (done) return 'second_customer';
    return linkProblem(env, d.payment_id, tagged ? 'checkout_record_gone' : 'no_checkout_tag');
  }
  // Dodo documents checkout_session_id on the payment object. Whether the
  // webhook payload carries it is not documented, so when the event lacks it
  // the payment is fetched rather than the link refused — refusing here would
  // take the money and credit nobody, silently, for every purchase.
  let sessionId = d.checkout_session_id || null;
  if (!sessionId && d.payment_id) {
    const payment = await dodo.getPayment(env, d.payment_id);
    // Could not ask Dodo. Answering 200 here would end delivery and leave a
    // paying customer unlinked for good; a 5xx makes Dodo deliver again, and
    // everything below is idempotent, so a later attempt completes the link.
    if (payment && payment.unavailable) {
      console.error('checkout link deferred: payment lookup unavailable', d.payment_id);
      return 'unavailable';
    }
    sessionId = (payment && payment.checkout_session_id) || null;
  }
  if (!row.session_id || row.session_id !== sessionId) {
    return linkProblem(env, d.payment_id, 'checkout_session_mismatch', row.session_id ? 'differs' : 'none stored');
  }
  // Checkout requires sign-in, so this is always set. Without it there is
  // nobody to give the credits to, and guessing would give them to the wrong
  // person.
  if (!row.uid) return linkProblem(env, d.payment_id, 'checkout_without_account');
  const linked = await link(env, row.uid, customerId, 'checkout');
  await env.DB.prepare(
    'INSERT OR IGNORE INTO purchases (payment_id, subscription_id, customer_id, uid, created_at) VALUES (?1, ?2, ?3, ?4, ?5)'
  ).bind(d.payment_id, d.subscription_id || null, customerId, row.uid, Date.now()).run();
  // Single use: later renewals of this subscription carry the same metadata
  // and must not re-link anything. An earlier failed attempt from this
  // browser no longer matters once one has gone through.
  await env.DB.prepare('DELETE FROM checkouts WHERE nonce = ?').bind(nonce).run();
  await env.DB.prepare('UPDATE checkouts SET failed_at = NULL WHERE install = ?').bind(row.install).run();
  // Two first purchases side by side: the credits sit on a second Dodo
  // customer the account does not follow. Counted in stats as stranded, and
  // listed, because only a merge in Dodo can fix it.
  if (linked === 'second_customer') {
    const prior = await env.DB.prepare('SELECT customer_id FROM links WHERE uid = ?').bind(row.uid).first();
    return linkProblem(env, d.payment_id, 'second_customer',
      `the account follows ${prior ? prior.customer_id : 'another customer'}; this payment is on ${customerId}`);
  }
  await purchaseLinked(env, d.payment_id, source);
  return 'linked';
}

async function customerLinked(env, customerId) {
  return Boolean(await env.DB.prepare('SELECT 1 FROM links WHERE customer_id = ?').bind(customerId).first());
}

// ── Payment health: what the owner sees without reading logs ────────────────
// Both tables come from migrations/0010. Until it has run every write here
// fails quietly into the log, and payments behave exactly as before.

async function noteOps(env, key, detail, by = 1) {
  await env.DB.prepare(
    `INSERT INTO ops_state (key, at, detail, n) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(key) DO UPDATE SET at = ?2, detail = ?3, n = ops_state.n + ?4`
  ).bind(key, Date.now(), detail == null ? null : String(detail).slice(0, 200), by).run()
    .catch(e => console.error('ops note failed', key, e && e.message));
}

// Some notes can come with every request: calls from an extension the server
// does not allow, or Gemini refusing every video while billing is off. Those
// are written at most once a minute per key in each Worker instance, and the
// ones in between are added to the next write, so a flood costs a few D1
// writes a minute rather than one per request. `max` bounds how many keys one
// instance tracks, which bounds the writes when every request names a new
// key. Counts can come out low (the last minute's may never be written),
// never high, so the admin page says "at least".
const OPS_EVERY_MS = 60 * 1000;
function opsDue(seen, key, max) {
  const now = Date.now();
  const s = seen.get(key);
  if (s && now - s.at < OPS_EVERY_MS) { s.skipped++; return 0; }
  if (!s && seen.size >= max) {
    for (const [k, v] of seen) if (now - v.at >= OPS_EVERY_MS) seen.delete(k);
    if (seen.size >= max) return 0;
  }
  seen.set(key, { at: now, skipped: 0 });
  return 1 + (s ? s.skipped : 0);
}

// The store copy runs under a different extension ID from the owner's
// unpacked one. Missing from ALLOWED_EXTENSION_IDS, every call from it is
// refused, and its users (the store reviewer first) cannot read one video.
// So a refused call from something shaped like an extension ID is logged and
// shown on /admin. Only that shape counts: a website's origin is not ours to
// report on. Anyone can send any Origin, so this is a hint for the owner and
// never changes the reply.
const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;
const unknownExtensionsSeen = new Map();
async function noteUnknownExtension(env, origin) {
  const m = EXTENSION_ORIGIN_RE.exec(origin);
  if (!m) return;
  console.error('refused a call from extension', m[1], '- not in ALLOWED_EXTENSION_IDS');
  const by = opsDue(unknownExtensionsSeen, m[1], 20);
  if (by) await noteOps(env, 'unknown_extension', m[1], by);
}

// Every video runs on one Gemini key, so a spend cap, a used-up quota,
// prepaid credit at zero, billing turned off or a bad key stops every video
// at once. The admin page shows the last refusal and how many there were on
// its UTC day: gemini_limit_day holds the day in detail and starts counting
// again when the day changes. Refusals held back since the last write came
// after it, so they join today's count only when that write was today too;
// otherwise some may belong to an earlier day and today's count starts at 1.
const geminiLimitsSeen = new Map();
async function noteGeminiLimit(env, detail) {
  console.error('gemini refused for billing or limits', detail);
  const prev = geminiLimitsSeen.get('gemini');
  const prevAt = prev ? prev.at : null;
  const by = opsDue(geminiLimitsSeen, 'gemini', 1);
  if (!by) return;
  const today = dayKey();
  const todayBy = prevAt !== null && dayKey(prevAt) === today ? by : 1;
  await Promise.all([
    noteOps(env, 'gemini_limit', detail, by),
    env.DB.prepare(
      `INSERT INTO ops_state (key, at, detail, n) VALUES ('gemini_limit_day', ?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET at = ?1, detail = ?2,
         n = CASE WHEN ops_state.detail = ?2 THEN ops_state.n + ?3 ELSE ?3 END`
    ).bind(Date.now(), today, todayBy).run()
      .catch(e => console.error('ops note failed', 'gemini_limit_day', e && e.message)),
  ]);
}

// One row per payment that took money and reached no account, so the admin
// page can list it until it is linked. Returns the reason for the caller.
async function linkProblem(env, paymentId, reason, detail) {
  console.error('purchase not linked:', reason, paymentId || 'no payment id', detail || '');
  if (!paymentId) {
    await noteOps(env, 'link_problem_no_id', reason);
    return reason;
  }
  await env.DB.prepare(
    `INSERT INTO link_problems (payment_id, reason, detail, at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(payment_id) DO UPDATE SET reason = ?2, detail = ?3, at = ?4
     WHERE link_problems.reason != 'second_customer'`
  ).bind(String(paymentId).slice(0, 64), reason, detail || null, Date.now()).run()
    .catch(e => console.error('link problem not recorded', e && e.message));
  return reason;
}

async function purchaseLinked(env, paymentId, source) {
  if (source === 'webhook') {
    // Written first, so a backup check linking this same payment at the same
    // moment sees it before its own label could land.
    await noteOps(env, 'webhook_linked_payment', paymentId);
    await noteOps(env, 'purchase_linked', source);
  } else {
    // The webhook is the normal way in. A purchase found by anything else
    // means the webhook did not deliver it, which the admin page points out.
    // The backup check and the webhook can link the same purchase at the same
    // moment; when the webhook has linked this payment, its label stands.
    await env.DB.prepare(
      `INSERT INTO ops_state (key, at, detail, n) VALUES ('purchase_linked', ?1, ?2, 1)
       ON CONFLICT(key) DO UPDATE SET at = ?1, detail = ?2, n = ops_state.n + 1
       WHERE NOT EXISTS (SELECT 1 FROM ops_state o WHERE o.key = 'webhook_linked_payment' AND o.detail = ?3)`
    ).bind(Date.now(), String(source), String(paymentId || '')).run()
      .catch(e => console.error('ops note failed', 'purchase_linked', e && e.message));
    await noteOps(env, 'purchase_linked_without_webhook', source);
  }
  if (paymentId) {
    await env.DB.prepare('DELETE FROM link_problems WHERE payment_id = ?').bind(paymentId).run()
      .catch(e => console.error('link problem not cleared', e && e.message));
  }
}

// ── Backup for a missed webhook ──────────────────────────────────────────────
// A purchase reaches its account through one Dodo message. If that message
// never comes (the endpoint was not subscribed, was disabled, or Dodo gave
// up), the money is taken and the buyer stays on Free. So every checkout this
// Worker opened that has not linked yet is also asked about directly: while
// the buyer's panel waits ('Confirming payment', or the popup opening), and
// from the 10-minute cron for anyone who has closed it. The same checks as
// the webhook decide the link, so this can never link anything the webhook
// would have refused.

// While someone is waiting, each open checkout is asked about at most this
// often: the panel polls every 5 seconds.
const REPAIR_WAITING_MS = 30 * 1000;
const REPAIR_WAITING_WINDOW_MS = 24 * 3600 * 1000;
// From the cron: often at first, then rarely, and not at all after 3 days.
// An abandoned checkout is asked about about 37 times in all.
const REPAIR_CRON_WINDOW_MS = 3 * 86400 * 1000;
// Each one is up to two Dodo calls, after up to 50 refund calls in the same run.
const REPAIR_CRON_PER_RUN = 10;
const repairEvery = (ageMs) =>
  ageMs < 3600 * 1000 ? 9 * 60 * 1000 : ageMs < 86400 * 1000 ? 55 * 60 * 1000 : 355 * 60 * 1000;

// Asks Dodo whether one open checkout has been paid, and links it if so.
// Claims the row first, so two polls at once ask Dodo once.
async function repairCheckout(env, row, now, notBefore, source) {
  const claim = await env.DB.prepare(
    'UPDATE checkouts SET checked_at = ?1 WHERE nonce = ?2 AND (checked_at IS NULL OR checked_at < ?3)'
  ).bind(now, row.nonce, notBefore).run();
  if (!claim || !claim.meta || !claim.meta.changes) return null;
  const s = await dodo.getCheckoutStatus(env, row.session_id);
  if (!s || s.unavailable || s.payment_status !== 'succeeded' || !s.payment_id) return null;
  const p = await dodo.getPayment(env, s.payment_id);
  if (!p || p.unavailable || p.status !== 'succeeded') return null;
  // Refunded or disputed: the owner has already answered this purchase.
  // Nothing to link and nothing for the admin page; the checkout is closed so
  // it is not asked about again.
  if (!linkable(p)) {
    console.log('paid checkout not linked: refunded or disputed', p.payment_id);
    await env.DB.prepare('DELETE FROM checkouts WHERE nonce = ?').bind(row.nonce).run();
    return 'refunded';
  }
  const customerId = p.customer && p.customer.customer_id;
  if (!customerId) return linkProblem(env, p.payment_id, 'no_customer');
  const r = await linkFromPayment(env, p, customerId, source);
  if (r === 'linked') {
    console.log('purchase linked without its webhook', source, p.payment_id);
    await recordSubscriptionOf(env, p, customerId);
  }
  return r;
}

// For one account, while it is looking. Returns true when something linked.
async function repairForAccount(env, who) {
  const now = Date.now();
  let linked = false;
  try {
    const { results } = await env.DB.prepare(
      `SELECT nonce, session_id FROM checkouts WHERE uid = ?1 AND session_id IS NOT NULL AND created_at > ?2
       AND (checked_at IS NULL OR checked_at < ?3) ORDER BY created_at DESC LIMIT 3`
    ).bind(who.uid, now - REPAIR_WAITING_WINDOW_MS, now - REPAIR_WAITING_MS).all();
    for (const row of results || []) {
      if (await repairCheckout(env, row, now, now - REPAIR_WAITING_MS, 'backup check') === 'linked') linked = true;
    }
  } catch (e) {
    console.error('purchase backup check failed', e && e.message);
  }
  return linked;
}

// From the cron, for checkouts nobody is watching any more. Two minutes'
// grace first, so the webhook gets its chance.
// Only rows that are due are read, so ones that are not cannot take the
// places. Never-asked first, then the last hour's (a buyer who paid after
// the first look), then the longest since last asked: older abandoned
// checkouts wait their turn behind a fresh one, never the other way round.
async function repairOpenCheckouts(env, now) {
  const { results } = await env.DB.prepare(
    `SELECT nonce, session_id, created_at FROM checkouts
     WHERE session_id IS NOT NULL AND created_at < ?1 AND created_at > ?2
       AND (checked_at IS NULL OR checked_at <= ?3 - CASE WHEN ?3 - created_at < 3600000 THEN ?4
                                                         WHEN ?3 - created_at < 86400000 THEN ?5 ELSE ?6 END)
     ORDER BY checked_at IS NOT NULL, ?3 - created_at >= 3600000, checked_at, created_at DESC LIMIT ?7`
  ).bind(now - 2 * 60 * 1000, now - REPAIR_CRON_WINDOW_MS, now,
    repairEvery(0), repairEvery(3600 * 1000), repairEvery(86400 * 1000), REPAIR_CRON_PER_RUN).all();
  for (const row of results || []) {
    await repairCheckout(env, row, now, now - repairEvery(now - row.created_at) + 1, 'backup check');
  }
}

// The plan a customer is on, for display, the Manage button and the guard
// against a second subscription. Written from subscription.* webhooks, and
// from Dodo's own subscription record when a purchase is linked without its
// webhook (those events were most likely lost too). An old subscription's
// cancellation arriving late must not overwrite a newer active one, so a row
// only changes for its own subscription, for a new active one, or when
// nothing live is recorded.
const LIVE_PLAN = ['active', 'on_hold', 'past_due'];

// A snapshot read from Dodo (not a webhook) may be older than a webhook that
// has already written this subscription's row, so it only fills a row that
// is missing, still pending, or for another subscription that is not live.
async function recordSubscription(env, customerId, sub, snapshot = false) {
  await env.DB.prepare(
    `INSERT INTO customers (customer_id, plan, subscription_id, status, renews_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(customer_id) DO UPDATE SET plan = ?2, subscription_id = ?3, status = ?4, renews_at = ?5, updated_at = ?6
     WHERE ${snapshot
      ? `(customers.subscription_id = ?3 AND customers.status IN ('pending', ''))
         OR (customers.subscription_id != ?3 AND (?4 = 'active' OR customers.status NOT IN ('active', 'on_hold', 'past_due')))`
      : `customers.subscription_id = ?3 OR ?4 = 'active' OR customers.status NOT IN ('active', 'on_hold', 'past_due')`}`
  ).bind(customerId, dodo.planForProduct(env, sub.product_id), sub.subscription_id,
    String(sub.status || ''), sub.next_billing_date || null, Date.now()).run();
}

// The plan of a customer whose subscription purchase was linked, read from
// Dodo's own record and written where nothing newer is. With an account, its
// own purchases count too: a subscription stranded on a second Dodo customer
// (two first purchases side by side) still stops a second one, though only
// the followed customer's row is ever written. Returns the subscription's
// status, 'unavailable' when Dodo could not be asked, or null when nothing
// was bought as a subscription.
async function syncPlan(env, customerId, uid = null) {
  const bought = await env.DB.prepare(
    `SELECT customer_id, subscription_id FROM purchases
     WHERE (customer_id = ?1 OR uid = ?2) AND subscription_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`
  ).bind(customerId, uid).first().catch(() => null);
  if (!bought) return null;
  const sub = await dodo.getSubscription(env, bought.subscription_id);
  if (!sub) return null;
  if (sub.unavailable) return 'unavailable';
  if (bought.customer_id === customerId) {
    await recordSubscription(env, customerId, sub, true)
      .catch(e => console.error('plan not recorded', e && e.message));
  }
  return String(sub.status || '');
}

// Subscriptions linked in the last three days that still have no plan on
// record (their events never came, or Dodo said pending when the purchase
// was linked): asked again every 10 minutes until Dodo's answer is written.
async function repairPlans(env, now) {
  // Each customer's latest subscription purchase, newest first, when the
  // plan on record is missing, still pending, or an older one that has ended
  // (a returning subscriber's new plan).
  const { results } = await env.DB.prepare(
    `SELECT p.customer_id FROM purchases p LEFT JOIN customers c ON c.customer_id = p.customer_id
     WHERE p.subscription_id IS NOT NULL AND p.created_at > ?1 AND p.created_at < ?2
       AND p.created_at = (SELECT MAX(q.created_at) FROM purchases q WHERE q.customer_id = p.customer_id AND q.subscription_id IS NOT NULL)
       AND (c.customer_id IS NULL
         OR (c.subscription_id = p.subscription_id AND c.status IN ('pending', ''))
         OR (c.subscription_id IS NOT p.subscription_id AND c.status NOT IN ('active', 'on_hold', 'past_due')))
     ORDER BY p.created_at DESC LIMIT 5`
  ).bind(now - REPAIR_CRON_WINDOW_MS, now - 2 * 60 * 1000).all();
  for (const r of results || []) await syncPlan(env, r.customer_id);
}

// After a link made without the webhook: the plan record the lost
// subscription events would have written. Read only at Dodo. If Dodo cannot
// be asked, or says pending, repairPlans asks again from the cron.
async function recordSubscriptionOf(env, payment, customerId) {
  if (!payment.subscription_id) return;
  const sub = await dodo.getSubscription(env, payment.subscription_id);
  if (!sub || sub.unavailable || !sub.subscription_id) {
    console.error('plan not recorded after link', payment.subscription_id, sub && sub.unavailable ? 'unavailable' : 'not found');
    return;
  }
  await recordSubscription(env, customerId, sub, true)
    .catch(e => console.error('plan not recorded after link', e && e.message));
}

// Fully refunded or disputed money is not linked by anything but the webhook
// that saw the payment go through: a full refund is the owner's answer to a
// purchase that never arrived, and the credits must not then arrive as well.
// A partial refund (goodwill, a price difference) leaves a purchase that is
// still owed its credits. Dodo keeps a refunded payment at status 'succeeded'
// and says so in refund_status ('partial' or 'full') and disputes.
function linkable(p) {
  if (!p || p.status !== 'succeeded') return false;
  if (p.refund_status === 'full') return false;
  const open = (p.disputes || []).some(x => !/won|cancelled/.test(String((x && x.dispute_status) || '')));
  if (open) return false;
  if (p.dispute_status && !/won|cancelled/.test(String(p.dispute_status))) return false;
  return true;
}

async function markCheckoutFailed(env, metadata) {
  const nonce = metadata && metadata.rc;
  if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) return;
  await env.DB.prepare('UPDATE checkouts SET failed_at = ?1 WHERE nonce = ?2 AND failed_at IS NULL')
    .bind(Date.now(), nonce).run();
}

async function maintenance(env) {
  const now = Date.now();
  // First, so the paid refunds it queues are paid in the loop below.
  await refundDeadClaims(env, now - CLAIM_TTL_MS)
    .catch(e => console.error('dead claim refunds failed', e && e.message));
  const { results } = await env.DB.prepare(
    'SELECT key, customer_id, amount FROM pending_refunds ORDER BY created_at LIMIT 50'
  ).all();
  for (const r of results || []) await payRefund(env, r.key, r.customer_id, r.amount);
  // Before old checkouts are deleted below: a paid one still unlinked gets
  // its last chances here.
  await repairOpenCheckouts(env, now)
    .catch(e => console.error('purchase backup check failed', e && e.message));
  await repairPlans(env, now)
    .catch(e => console.error('plan backup check failed', e && e.message));
  // One small row per checkout, and the successful ones are deleted as they
  // link, so holding the rest for a month costs nothing and outlasts any
  // plausible webhook retry window. At two days a late delivery found no row
  // and the buyer got nothing.
  await env.DB.prepare('DELETE FROM checkouts WHERE created_at < ?').bind(now - 30 * 86400000).run();
  // Only claims that never charged anything, or charged before charges were
  // recorded: one that holds a charge goes through refundDeadClaims instead,
  // and is retried every run until its refund lands.
  await env.DB.prepare('DELETE FROM unlocks WHERE pending = 1 AND charge_req IS NULL AND created_at < ?')
    .bind(now - 86400000).run()
    .catch(e => console.error('claim prune failed', e && e.message));
  await env.DB.prepare('DELETE FROM analyses WHERE created_at < ?').bind(now - 86400000).run();
  // A tombstone only needs to outlive the 60-day session tokens minted before
  // the deletion. Past that nothing can recreate the account, and the privacy
  // policy promises that nothing of the person remains.
  await env.DB.prepare('DELETE FROM deleted_accounts WHERE deleted_at < ?').bind(now - 60 * 86400000).run()
    .catch(e => console.error('tombstone prune failed', e && e.message));
  // A payment still unlinked after three months has been dealt with by hand
  // or refunded; Dodo's own records outlive this list.
  await env.DB.prepare('DELETE FROM link_problems WHERE at < ?').bind(now - 90 * 86400000).run()
    .catch(e => console.error('link problem prune failed', e && e.message));
  // Every usage row is a counter for one month (reserve() suffixes the month,
  // synthfail keys the day too), so nothing reads a row a month after its
  // last write. Free counts are keyed on raw Google account IDs, and the
  // privacy policy says they go about two months after their last update.
  await env.DB.prepare('DELETE FROM usage WHERE updated_at < ?').bind(now - 62 * 86400000).run()
    .catch(e => console.error('usage prune failed', e && e.message));
}

// ── Gemini ───────────────────────────────────────────────────────────────────

function sumMeters(meters) {
  const total = { in: 0, out: 0, visible: 0, thoughts: 0 };
  for (const m of meters) {
    total.in += m.in || 0; total.out += m.out || 0;
    total.visible += m.visible || 0; total.thoughts += m.thoughts || 0;
    if (m.audioTokens) total.audioTokens = (total.audioTokens || 0) + m.audioTokens;
    if (m.videoTokens) total.videoTokens = (total.videoTokens || 0) + m.videoTokens;
    if (m.model && !total.model) total.model = m.model;
  }
  return total;
}

const MERGE_PROMPT = (parts, totalSec) => `Below are notes on the consecutive parts of one ${Math.round(totalSec / 60)}-minute video, in order. Write one account of the whole video from them, in English. Return one JSON object:
- takeaways: 5-8 key points across the whole video, each under 20 words, in the order the video makes them
- fullSummary: ${parts.length > 3 ? '250-350' : '180-260'} words summarizing the whole video from start to finish, plain text
- videoType: one of tutorial, lecture, interview, news, entertainment, other

${parts.map(p => `PART ${hms(p.win[0])}-${hms(p.win[1])}
Takeaways: ${p.summary.takeaways.join(' | ')}
Summary: ${p.summary.fullSummary}
Chapters: ${p.chapters.map(c => c.title).join('; ')}`).join('\n\n')}`;

const MERGE_SCHEMA = {
  type: 'object',
  properties: {
    takeaways: { type: 'array', items: { type: 'string' } },
    fullSummary: { type: 'string' },
    videoType: { type: 'string' },
  },
  required: ['takeaways', 'fullSummary', 'videoType'],
};

// One part is the old single answer as it was. Several are joined: chapters
// in order, clips ranked across the whole video, and the summary rewritten
// from the parts' own summaries by one more, text-only, call. The parts are
// already paid for, so a failed rewrite falls back to stitching them rather
// than refunding a video that was read in full.
async function mergeParts(results, parts, env, meter, deadline = Infinity) {
  if (results.length === 1) return results[0];
  const withWin = results.map((r, i) => ({ ...r, win: parts[i] }));
  const totalSec = parts[parts.length - 1][1];
  const clips = results.flatMap(r => r.clips)
    .sort((a, b) => (b.replayBacked === a.replayBacked
      ? (b.score || 0) - (a.score || 0)
      : (b.replayBacked ? 1 : -1)))
    .slice(0, Math.min(10, 4 + results.length));
  const chapters = results.flatMap(r => r.chapters).sort((a, b) => a.startSec - b.startSec);
  let summary;
  try {
    const m = { in: 0, out: 0 };
    // Short leash: whatever the parts left of the read's deadline. The parts
    // are read and paid for, so running out of time here stitches them
    // rather than throwing the video away.
    const leash = Math.min(MERGE_TIMEOUT_MS, deadline - Date.now());
    if (leash < MERGE_MIN_MS) throw new Error('no time left to merge');
    // Not noted on the admin page (note = false): a refused merge stitches
    // the parts below, so the video is still served. The parts' own calls
    // note a real outage.
    const merged = await callGeminiText(MERGE_PROMPT(withWin, totalSec), env, m, MERGE_SCHEMA, leash, false);
    Object.assign(meter, sumMeters([meter, m]));
    if (!Array.isArray(merged.takeaways) || typeof merged.fullSummary !== 'string'
      || !merged.fullSummary.trim() || !merged.takeaways.some(t => String(t).trim())) throw new Error('merge shape');
    summary = {
      takeaways: merged.takeaways.map(t => String(t).trim()).filter(Boolean).slice(0, 8),
      fullSummary: merged.fullSummary,
      videoType: typeof merged.videoType === 'string' ? merged.videoType : results[0].summary.videoType,
    };
  } catch (err) {
    console.error('merge failed, stitching parts', err && err.message);
    summary = {
      takeaways: results.flatMap(r => r.summary.takeaways.slice(0, 2)).slice(0, 8),
      fullSummary: results.map(r => r.summary.fullSummary).join('\n\n'),
      videoType: results[0].summary.videoType,
    };
  }
  return { summary, chapters, clips };
}

// Gemini refusing the account rather than this one request. Google's answers
// for those (AI Studio docs, "Troubleshooting" and "API errors", read 26 Dec
// 2026): 429 RESOURCE_EXHAUSTED for rate limits and quotas, 402 for prepaid
// credit used up, 403 PERMISSION_DENIED for a billing problem, a leaked key
// or a project denied access, 401 for a key that is invalid or expired, and
// 400 FAILED_PRECONDITION or INVALID_ARGUMENT whose message names billing or
// the API key ("API key not valid. Please pass a valid API key."). The bare
// 400 "Request contains an invalid argument." is what a private or removed
// video gets (genericRefusal): no status and no word below matches it.
const LIMIT_HTTP = new Set([401, 402, 403, 429]);
const LIMIT_STATUSES = new Set(['RESOURCE_EXHAUSTED', 'PERMISSION_DENIED', 'UNAUTHENTICATED']);
const LIMIT_WORDS_RE = /billing|quota|exhausted|spend|prepa(?:y|id)|depleted|\bapi[ _]?key/i;

// What the admin page shows for a refusal of the account: the HTTP status,
// Gemini's status and the start of its message. null when the refusal is
// about this request alone. Links are taken out, because Gemini's message
// can repeat the video's address, and nothing about a user or a video is kept.
function limitDetail(http, status, message) {
  const msg = typeof message === 'string' ? message : '';
  if (!LIMIT_HTTP.has(http) && !LIMIT_STATUSES.has(status) && !LIMIT_WORDS_RE.test(msg)) return null;
  const said = msg.replace(/\S*:\/\/\S*/g, '[link]')
    .replace(/\b(?:www\.|m\.)?youtu(?:be\.com|\.be)\/\S*/gi, '[link]')
    .replace(/\bv=[\w-]{11}/g, 'v=[video]')
    .replace(/AIza[\w-]{10,}/g, '[key]')
    .replace(/\s+/g, ' ').trim();
  return `HTTP ${http} ${status || '-'}: ${said.slice(0, 120)}`;
}

// The same, from the text of a Gemini error reply.
function geminiLimit(http, text) {
  let e = null;
  try { e = JSON.parse(text).error; } catch { e = null; }
  return limitDetail(http, e && typeof e.status === 'string' ? e.status : null, e && e.message);
}

// `note` false: a refusal is not shown on the admin page. The merge of a long
// video's parts passes it, because a failed merge stitches the parts and the
// video is still served.
async function callGeminiText(prompt, env, meter = null, schema = SYNTH_SCHEMA, timeoutMs = GEMINI_TIMEOUT_MS, note = true) {
  const body = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 4096,
      responseMimeType: 'application/json', responseSchema: schema },
  });
  let res, limit = null, seen = '';
  for (const m of MODEL_CHAIN) {
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${env.GEMINI_API_KEY}`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      // A hung upstream must come back as a failure the caller can refund,
      // not as a request that never answers. Google may or may not have
      // billed it; refunding the person is the right default either way.
      console.error('gemini unreachable', m, err && err.name);
      throw upstreamError('UPSTREAM_TIMEOUT', false);
    }
    if (!CAPACITY_STATUSES.has(res.status)) break;
    // A quota or spend cap answers 429 on every model. Read now, it is not
    // lost when the next model answers 503 or 404 instead.
    if (res.status === 429) { seen = await res.text().catch(() => ''); limit = geminiLimit(429, seen) || limit; }
    console.error('gemini capacity (synthesis)', m, res.status, 'trying next model');
  }
  if (!res.ok) {
    console.error('gemini text error', res.status);
    // An earlier model's 429 counts only when the last model was out of
    // capacity too. A last model that answered something else took the
    // request, so the account was not blocked.
    limit = geminiLimit(res.status, res.bodyUsed ? seen : await res.text().catch(() => ''))
      || (CAPACITY_STATUSES.has(res.status) ? limit : null);
    if (limit && note) await noteGeminiLimit(env, limit);
    throw upstreamError(`GEMINI_${res.status}`, false);
  }
  const data = await res.json();
  readUsage(data, meter);
  const candidate = data && data.candidates && data.candidates[0];
  const finish = candidate && candidate.finishReason;

  // Without this the truncated JSON falls through to JSON.parse and surfaces as
  // a parse error, which hides the real cause: the answer was cut off mid-write.
  if (finish === 'MAX_TOKENS') throw upstreamError('TRUNCATED_RESPONSE', true);

  const raw = candidate?.content?.parts?.[0]?.text;
  if (!raw) throw upstreamError(finish ? `EMPTY_RESPONSE_${finish}` : 'EMPTY_RESPONSE', true);
  try { return JSON.parse(raw); } catch { throw upstreamError('BAD_JSON', true); }
}

// `stop` is the read's deadline. Given one, it replaces the per-call timeout,
// and a call it ends is reported as TIMEOUT.
async function callGemini(videoUrl, env, extra, spans = [], meter = null, fps = VIDEO_FPS, model = null, knownSec = null, win = [0, SEGMENT_SECONDS], stop = null) {
  // An explicit model is for measurement and must not silently switch.
  const chain = model ? [model] : MODEL_CHAIN;
  const body = JSON.stringify({
    contents: [{
      parts: [
        { text: ANALYSIS_PROMPT + (extra || '') },
        {
          fileData: { mimeType: 'video/mp4', fileUri: videoUrl },
          videoMetadata: { startOffset: `${Math.round(win[0])}s`, endOffset: `${Math.round(win[1])}s`, fps },
        },
      ],
    }],
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: 8192,
      mediaResolution: 'MEDIA_RESOLUTION_LOW',
      responseMimeType: 'application/json',
      responseSchema: ANALYSIS_SCHEMA,
    },
  });

  let res, used, limit = null, seen = '';
  for (const m of chain) {
    used = m;
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${env.GEMINI_API_KEY}`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body,
          signal: stop || AbortSignal.timeout(VIDEO_PART_TIMEOUT_MS) });
    } catch (err) {
      // A hung upstream must come back as a failure the caller can refund,
      // not as a request that never answers. Google may or may not have
      // billed it; refunding the person is the right default either way.
      console.error('gemini unreachable', m, err && err.name);
      throw upstreamError(stop && stop.aborted ? 'TIMEOUT' : 'UPSTREAM_TIMEOUT', false);
    }
    if (!CAPACITY_STATUSES.has(res.status)) break;
    // A quota or spend cap answers 429 on every model. Read now, it is not
    // lost when the next model answers 503 or 404 instead.
    if (res.status === 429) { seen = await res.text().catch(() => ''); limit = geminiLimit(429, seen) || limit; }
    console.error('gemini capacity', m, res.status, 'trying next model');
  }
  if (meter) meter.model = used;

  if (!res.ok) {
    const detail = res.bodyUsed ? seen : await res.text().catch(() => '');
    // Never surface the upstream body — it can echo the key back.
    console.error('gemini error', res.status, detail.slice(0, 400));
    // Billing, a quota or the key: every new video fails until the owner
    // acts, so the admin page says so (noteGeminiLimit). An earlier model's
    // 429 counts only when the last model was out of capacity too: a last
    // model that answered something else (a private video's bare 400, a 500)
    // took the request, so the account was not blocked.
    limit = geminiLimit(res.status, detail) || (CAPACITY_STATUSES.has(res.status) ? limit : null);
    if (limit) await noteGeminiLimit(env, limit);
    throw upstreamError(`GEMINI_${res.status}`, false);
  }

  // Past this point Google has charged us regardless of what comes back.
  const data = await res.json().catch(() => null);
  // Cut off mid-answer by the deadline. Not marked billed: that would refuse
  // the video for hours as if the model had failed on it.
  if (!data && stop && stop.aborted) throw upstreamError('TIMEOUT', false);
  readUsage(data, meter);
  const candidate = data && data.candidates && data.candidates[0];
  const finish = candidate && candidate.finishReason;

  if (finish === 'MAX_TOKENS') throw upstreamError('TRUNCATED_RESPONSE', true);

  const raw = candidate && candidate.content && candidate.content.parts
    && candidate.content.parts[0] && candidate.content.parts[0].text;
  if (!raw) throw upstreamError(finish ? `EMPTY_RESPONSE_${finish}` : 'EMPTY_RESPONSE', true);

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw upstreamError('BAD_JSON', true);
  }
  return shapeAnalysis(parsed, spans, knownSec || watchedSeconds(meter), win);
}

// Only the summary is mandatory: a video can honestly have no clip-worthy
// moment, and one malformed chapter should not throw away a paid-for summary.
function shapeAnalysis(parsed, spans, watchedSec, win = [0, SEGMENT_SECONDS]) {
  if (!Array.isArray(parsed.takeaways) || typeof parsed.fullSummary !== 'string') {
    throw upstreamError('BAD_SHAPE', true);
  }
  // Valid JSON with nothing in it is still nothing: charging for it, and
  // caching it for every later viewer, would sell an empty page.
  const takeaways = parsed.takeaways.map(t => String(t).trim()).filter(Boolean);
  if (!takeaways.length || !parsed.fullSummary.trim()) throw upstreamError('BAD_SHAPE', true);

  // Timed results are clamped to the stretch Gemini actually watched, so a
  // hallucinated timestamp cannot send the player past the end of the video.
  // A part is asked for timestamps from the start of the full video, but a
  // part that starts at 1:00:00 and comes back saying 04:00 meant four minutes
  // into its own stretch: everything a part can see is at or after its start,
  // so anything earlier is read as relative to it.
  const from = win[0];
  const limit = Math.min(win[1], watchedSec ? from + watchedSec : win[1], MAX_VIDEO_SECONDS);
  const timed = (arr) => (Array.isArray(arr) ? arr : [])
    .map(({ start, end, ...rest }) => ({ ...rest, startSec: toSec(start), endSec: toSec(end) }))
    .map(x => (from > 0 && x.startSec < from ? { ...x, startSec: x.startSec + from, endSec: x.endSec + from } : x))
    .filter(x => Number.isFinite(x.startSec) && Number.isFinite(x.endSec) && x.endSec > x.startSec && x.startSec < limit)
    .map(x => ({ ...x, startSec: Math.max(from, x.startSec), endSec: Math.min(limit, x.endSec) }));

  // A model that offered chapters and had every one rejected did not describe
  // a chapterless video — it wrote timestamps in a shape toSec does not read.
  // Caching that would serve an empty chapter list for this video to everyone
  // for 90 days, so it is treated as the failed call it is and refunded.
  const chapters = timed(parsed.chapters);
  if (Array.isArray(parsed.chapters) && parsed.chapters.length && !chapters.length) {
    throw upstreamError('BAD_SHAPE', true);
  }

  return {
    summary: {
      takeaways: takeaways.slice(0, 5),
      fullSummary: parsed.fullSummary,
      videoType: typeof parsed.videoType === 'string' ? parsed.videoType : 'other',
    },
    chapters: chapters.sort((a, b) => a.startSec - b.startSec).slice(0, 8),
    // Replay-backed clips sit on a section viewers actually rewound to — evidence
    // the model cannot produce on its own — so they earn a lower bar and sort first.
    clips: timed(parsed.clips)
      .map(c => ({ ...c, replayBacked: overlaps(c, spans) }))
      .filter(c => c.replayBacked || (c.score || 0) >= CLIP_SCORE_FLOOR)
      .sort((a, b) => (b.replayBacked === a.replayBacked
        ? (b.score || 0) - (a.score || 0)
        : (b.replayBacked ? 1 : -1)))
      .slice(0, 5),
  };
}

function upstreamError(message, billed) {
  const err = new Error(message);
  err.billed = billed;
  return err;
}

// The day's budget is spent: nothing frees up until midnight UTC, so this is
// told apart from CAPACITY, which reads as a moment's congestion, and the
// reply says when it lifts. A missing cap is a deploy fault with no reset
// time and stays CAPACITY. The pool says whose budget ran out: customers
// draw on a separate, larger one.
function dailyRefusal(cap, pool) {
  if (cap === 'unset') return upstreamError('CAPACITY', false);
  const err = upstreamError('DAILY_LIMIT', false);
  err.pool = pool;
  return err;
}

// Codes safe to name to the caller. Everything else collapses to UPSTREAM_FAILED
// so no detail about the provider or the key can leak through an error body.
const CLIENT_SAFE_ERRORS = new Set([
  'TRUNCATED_RESPONSE', 'BAD_SHAPE', 'BAD_JSON', 'EMPTY_RESPONSE', 'MODEL_DECLINED', 'IN_PROGRESS', 'CAPACITY',
  'DAILY_LIMIT', 'TIMEOUT', 'VIDEO_UNAVAILABLE',
]);

// Gemini answering with no text and a reason (SAFETY, RECITATION, …) means
// it declined this video, which retrying will not change.
function clientCode(message) {
  const code = String(message || '');
  if (code.startsWith('EMPTY_RESPONSE_')) return 'MODEL_DECLINED';
  return CLIENT_SAFE_ERRORS.has(code) ? code : 'UPSTREAM_FAILED';
}

// `charged` tells the extension whether a credit was kept, so it never says
// "no credit was used" when one was.
function errorResponse(err, origin, env, extra = {}) {
  const code = clientCode(err && err.message);
  if (code === 'DAILY_LIMIT') {
    // resetsAt is an instant, so the extension can show it in local time.
    const resetsAt = nextDayStart();
    return json({ error: code, pool: err.pool || 'free', resetsAt, ...extra }, 429, origin, env,
      { 'Retry-After': String(Math.max(1, Math.ceil((Date.parse(resetsAt) - Date.now()) / 1000))) });
  }
  const busy = code === 'IN_PROGRESS' || code === 'CAPACITY';
  const status = busy ? 503 : code === 'TIMEOUT' ? 504 : code === 'VIDEO_UNAVAILABLE' ? 422 : 502;
  return json({ error: code, ...extra }, status, origin, env, code === 'IN_PROGRESS' ? { 'Retry-After': '20' } : undefined);
}

// Thinking tokens are billed at the output rate, so they are counted as output.
function readUsage(data, meter) {
  const u = data && data.usageMetadata;
  if (!u || !meter) return;
  meter.in = u.promptTokenCount || 0;
  meter.visible = u.candidatesTokenCount || 0;
  meter.thoughts = u.thoughtsTokenCount || 0;
  meter.out = meter.visible + meter.thoughts;
  meter.details = u.promptTokensDetails || null;
  const byModality = (m) => (u.promptTokensDetails || []).find(d => d && d.modality === m);
  const audio = byModality('AUDIO');
  const video = byModality('VIDEO');
  if (audio && audio.tokenCount) meter.audioTokens = audio.tokenCount;
  if (video && video.tokenCount) meter.videoTokens = video.tokenCount;
}

// ── Admin ────────────────────────────────────────────────────────────────────

async function handleAdmin(request, env, url) {
  // Only linking a payment changes anything, so only it is a POST: a link
  // preview or a prefetch of an admin URL can never trigger it.
  const method = url.pathname === '/admin/link' || url.pathname === '/admin/dismiss' ? 'POST' : 'GET';
  if (request.method !== method) return new Response('Method not allowed', { status: 405 });
  const token = env.ADMIN_TOKEN;
  // No secret configured means no admin surface at all, rather than an open one.
  if (!token || !sameSecret(url.searchParams.get('k') || '', token)) {
    return new Response('Not found', { status: 404 });
  }
  const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj, null, 1),
    { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

  switch (url.pathname) {
    case '/admin':
      return new Response(DASHBOARD_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    case '/admin/stats':
      return statsJson(env);
    case '/admin/dodo-check':
      return jsonRes(await dodoCheck(env, `${url.origin}/v1/dodo/webhook`));
    case '/admin/unlinked':
      return jsonRes(await unlinkedPayments(env));
    case '/admin/link': {
      // Linking moves a customer's credits, so a short admin password, which
      // was enough to read stats, is not enough for this.
      if (token.length < 24) {
        return jsonRes({ ok: false, reason: 'the admin password is too short to link payments (24 characters at least). Make a new one with `openssl rand -hex 24` (letters and digits only, safe in the address) and set it with `npx wrangler secret put ADMIN_TOKEN` — LAUNCH-CHECKLIST S0' }, 403);
      }
      const pay = url.searchParams.get('pay') || '';
      if (!/^pay_[A-Za-z0-9]+$/.test(pay)) return jsonRes({ ok: false, reason: 'bad payment id' }, 400);
      const r = await adminLink(env, pay, url.searchParams.get('email') || '', url.searchParams.get('force') || '');
      return jsonRes(r, r.ok ? 200 : 409);
    }
    // Takes a payment off the "could not be linked" list once it has been
    // dealt with some other way (refunded, merged at Dodo, a test purchase).
    // The reason is kept, so "Paid but not linked" still explains the payment
    // while Dodo lists it. Changes nothing at Dodo or in any account.
    case '/admin/dismiss': {
      const pay = url.searchParams.get('pay') || '';
      if (!/^pay_[A-Za-z0-9]+$/.test(pay)) return jsonRes({ ok: false, reason: 'bad payment id' }, 400);
      await env.DB.prepare('UPDATE link_problems SET dismissed_at = ? WHERE payment_id = ?').bind(Date.now(), pay).run();
      return jsonRes({ ok: true });
    }
    // Read-only look at one subscription or payment, to see why a checkout
    // failed. Only these two id shapes, only GET — never a passthrough.
    case '/admin/dodo-lookup': {
      const id = url.searchParams.get('id') || '';
      const path = /^sub_[A-Za-z0-9]+$/.test(id) ? `/subscriptions/${id}` : /^pay_[A-Za-z0-9]+$/.test(id) ? `/payments/${id}` : null;
      if (!path) return new Response('bad id', { status: 400 });
      const r = await fetch(`${dodo.dodoBase(env)}${path}`, { headers: { Authorization: `Bearer ${env.DODO_API_KEY}` } });
      // Customer details: never kept by a browser or a proxy, like every admin reply.
      return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    }
    case '/admin/trial': {
      const v = url.searchParams.get('v') || '';
      const fps = Number(url.searchParams.get('fps')) || VIDEO_FPS;
      if (!VIDEO_ID_RE.test(v)) return new Response('bad v', { status: 400 });
      const meter = {};
      const started = Date.now();
      const model = pickModel(url.searchParams.get('model'));
      // full=1 runs the whole paid path short of charging and caching:
      // measure, split into parts, read them side by side, merge.
      if (url.searchParams.get('full') === '1') {
        try {
          const yt = `https://www.youtube.com/watch?v=${v}`;
          const sec = await measureDuration(env, v);
          const parts = segmentsFor(sec);
          const meters = parts.map(() => ({ in: 0, out: 0 }));
          const results = await Promise.all(parts.map((win, i) =>
            callGemini(yt, env, partLine(win, i, parts.length), [], meters[i], fps, model,
              parts.length === 1 ? sec : null, win)));
          const total = sumMeters(meters);
          const result = await mergeParts(results, parts, env, total);
          return jsonRes({ videoId: v, durationSec: sec && Math.round(sec), credits: creditsFor(sec), parts,
            ms: Date.now() - started, usage: total, result });
        } catch (err) {
          return jsonRes({ videoId: v, error: err.message, ms: Date.now() - started }, 502);
        }
      }
      try {
        const result = await callGemini(`https://www.youtube.com/watch?v=${v}`, env, '', [], meter, fps, model);
        return jsonRes({ videoId: v, fps, model, ms: Date.now() - started, usage: meter, result });
      } catch (err) {
        return jsonRes({ videoId: v, fps, error: err.message, usage: meter }, 502);
      }
    }
    case '/admin/count': {
      const v = url.searchParams.get('v') || '';
      const end = Math.min(MAX_VIDEO_SECONDS, Math.max(1, Number(url.searchParams.get('end')) || MAX_VIDEO_SECONDS));
      if (!VIDEO_ID_RE.test(v)) return new Response('bad v', { status: 400 });
      const counted = await countVideoTokens(v, end, env.GEMINI_API_KEY,
        Number(url.searchParams.get('fps')) || null, pickModel(url.searchParams.get('model')) || MODEL);
      const audio = (counted.byModality || []).find(d => d && d.modality === 'AUDIO');
      const sec = audio ? audio.tokenCount / AUDIO_TOKENS_PER_SEC : null;
      // unreadable is the verdict a paid read would act on: true refuses the
      // video as VIDEO_UNAVAILABLE before any charge.
      return jsonRes({ videoId: v, endSec: end, ...counted, unreadable: videoUnreadable(counted) || (genericRefusal(counted) && await measuringWorks(env)),
        durationSec: sec && Math.round(sec), credits: sec && creditsFor(sec) });
    }
  }
  return new Response('Not found', { status: 404 });
}

// Read-only audit of the Dodo setup against what this Worker assumes. It only
// reads ids from our own config, so it cannot be pointed anywhere else — the
// Dodo key has write access and this must never become a passthrough.
async function dodoCheck(env, webhookUrl) {
  const base = dodo.dodoBase(env);
  const get = async (path) => {
    const r = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${env.DODO_API_KEY}` } });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  const problems = [];
  const credit = await get(`/credit-entitlements/${env.DODO_CREDIT_ID}`);
  if (credit.status !== 200) problems.push(`credit type ${env.DODO_CREDIT_ID}: HTTP ${credit.status}`);
  else {
    if (credit.data.overage_enabled) problems.push('credit type allows overage — debits could go below zero');
    if (credit.data.precision !== 0) problems.push(`credit precision is ${credit.data.precision}, expected 0`);
    if (credit.data.business_id !== env.DODO_BUSINESS_ID) problems.push('credit type belongs to another business');
  }
  const products = {};
  for (const [plan, id] of Object.entries(dodo.plans(env))) {
    const p = await get(`/products/${id}`);
    if (p.status !== 200) { problems.push(`${plan}: HTTP ${p.status}`); continue; }
    const d = p.data;
    const ce = (d.credit_entitlements || []).find(x => x.credit_entitlement_id === env.DODO_CREDIT_ID);
    // discount_bps is current (1050 = 10.5%); discount is the older whole-percent field.
    const discountPct = d.price.discount_bps != null ? Number(d.price.discount_bps) / 100 : Number(d.price.discount) || 0;
    const taxInclusive = d.price.tax_inclusive ?? d.tax_inclusive ?? null;
    products[plan] = {
      name: d.name, price: d.price.price / 100, recurring: d.is_recurring,
      every: d.is_recurring ? `${d.price.payment_frequency_count} ${d.price.payment_frequency_interval}` : null,
      credits: ce ? Number(ce.credits_amount) : 0, creditsExpireDays: ce ? ce.expires_after_days : null,
      licenseKeys: d.license_key_enabled, activations: d.license_key_activations_limit,
      taxInclusive, discountPct,
    };
    if (!ce) problems.push(`${plan}: grants no video credits`);
    // The panel, site and listing quote one price ($5 a month, $6 once). Tax
    // added on top or a product discount makes checkout disagree with that, and
    // "Copy to Live Mode" is the easy moment for either to slip in unnoticed.
    if (taxInclusive === false) problems.push(`${plan}: tax is added on top of $${d.price.price / 100} — tick Tax Inclusive Pricing`);
    if (discountPct > 0) problems.push(`${plan}: ${discountPct}% discount on the product — buyers pay less than the advertised $${d.price.price / 100}`);
    // Sign-in replaced them. Left on, Dodo keeps emailing buyers a key that
    // nothing accepts, and re-enabling it later would otherwise go unnoticed.
    if (d.license_key_enabled) problems.push(`${plan}: license keys on — turn them off, sign-in replaced them`);
    // The Terms promise unused monthly videos do not roll over. The only place
    // that is enforced is the credit expiry on the Dodo product, so a plan
    // whose credits outlive the cycle is a contract the code cannot keep.
    if (ce && d.is_recurring && (!ce.expires_after_days || ce.expires_after_days > 35 || ce.expires_after_days < 28)) {
      problems.push(`${plan}: credits expire after ${ce.expires_after_days ?? 'never'} days — must match the monthly cycle (28–35), Terms say unused videos don't roll over`);
    }
    if (d.is_recurring && !(d.price.payment_frequency_interval === 'Month' && d.price.payment_frequency_count === 1)) {
      problems.push(`${plan}: bills every ${d.price.payment_frequency_count} ${d.price.payment_frequency_interval}, expected every 1 Month`);
    }
    if (plan === 'pack' && ce && ce.expires_after_days && ce.expires_after_days < 365) {
      problems.push(`pack: credits expire after ${ce.expires_after_days} days, expected 365`);
    }
  }
  const webhook = await webhookCheck(env, webhookUrl, problems);
  return {
    mode: env.DODO_MODE, business: env.DODO_BUSINESS_ID,
    credit: credit.status === 200 ? { name: credit.data.name, precision: credit.data.precision,
      overage: credit.data.overage_enabled, rollover: credit.data.rollover_enabled } : null,
    products, problems, webhookSecretSet: Boolean(env.DODO_WEBHOOK_SECRET), webhook,
  };
}

// The setting that failed in test mode on 20 Dec: the endpoint existed at the
// right address, but was not sent payment.succeeded, so Dodo took the money
// and the buyer got nothing. Read by content, every time: which endpoint
// points here, whether it is on, and which events it is sent.
async function webhookCheck(env, webhookUrl, problems) {
  // Built from the host alone, so opening this page over http:// still
  // expects the https address Dodo must use.
  const host = new URL(webhookUrl).hostname.toLowerCase();
  webhookUrl = `https://${host}/v1/dodo/webhook`;
  const out = { url: webhookUrl, endpoints: [], notes: [] };
  if (!env.DODO_WEBHOOK_SECRET) problems.push('webhook signing secret is not set — run: npx wrangler secret put DODO_WEBHOOK_SECRET');
  const listed = await dodo.listWebhooks(env);
  if (!listed.endpoints) {
    problems.push(`webhooks: Dodo would not list them (HTTP ${listed.status}) — check Developer → Webhooks by hand: one endpoint at ${webhookUrl}, enabled, with the ${dodo.WEBHOOK_EVENTS.length} events in SETUP.md section 6`);
  } else {
    const parse = (u) => { try { return new URL(String(u || '')); } catch { return null; } };
    // Ours means it reaches this Worker; how exactly it is written is
    // checked below, one plain problem per difference.
    const onHost = (u) => { const x = parse(u); return Boolean(x && x.hostname.toLowerCase() === host); };
    // The path the server answers, with or without one slash at the end.
    const rightPath = (u) => parse(u).pathname.replace(/\/$/, '') === '/v1/dodo/webhook';
    const ours = listed.endpoints.filter(e => onHost(e.url) && rightPath(e.url));
    const wrongPath = listed.endpoints.filter(e => onHost(e.url) && !rightPath(e.url));
    for (const e of listed.endpoints) {
      const events = Array.isArray(e.filter_types) ? e.filter_types : [];
      out.endpoints.push({ id: e.id, url: e.url, disabled: Boolean(e.disabled), events: events.length,
        missing: ours.includes(e) && events.length ? dodo.WEBHOOK_EVENTS.filter(t => !events.includes(t)) : [] });
      if (!onHost(e.url)) out.notes.push(`another endpoint sends to ${e.url} — delete it if nothing uses it`);
    }
    // An endpoint on this server at a path it does not answer gets 404 for
    // every delivery. Beside a right one it is a leftover to delete; alone it
    // is the endpoint, with the address mistyped.
    for (const e of wrongPath) {
      const path = parse(e.url).pathname;
      if (ours.length) out.notes.push(`the endpoint ${e.id} sends to ${path}, which does not exist (every delivery gets 404) — delete it in Dodo; keep ${ours.map(x => x.id).join(', ')}, which send${ours.length > 1 ? '' : 's'} to the right address`);
      else problems.push(`webhooks: the endpoint ${e.id} sends to ${path}, which does not exist — change its address to ${webhookUrl}, or every delivery gets 404 and buyers get nothing`);
    }
    if (!ours.length) {
      if (!wrongPath.length) problems.push(`webhooks: no endpoint sends to ${webhookUrl} — Dodo takes payments and the buyers get nothing`);
    } else {
      if (ours.length > 1) problems.push(`webhooks: ${ours.length} endpoints (${ours.map(x => x.id).join(', ')}) send to ${webhookUrl} — each has its own signing secret and the server holds only one. Keep one (an enabled one), delete the others, then copy the kept endpoint's Signing secret from Dodo and run npx wrangler secret put DODO_WEBHOOK_SECRET again`);
      for (const e of ours) {
        const events = Array.isArray(e.filter_types) ? e.filter_types : [];
        const u = parse(e.url);
        if (u.protocol !== 'https:') problems.push(`webhooks: the endpoint ${e.id} uses ${u.protocol.replace(':', '')} — change the address to start with https://`);
        if (u.search) out.notes.push(`the endpoint ${e.id} address has "${u.search}" at the end — harmless, but not needed`);
        // Beside an enabled one, a disabled duplicate is covered by "keep one".
        if (e.disabled && !(ours.length > 1 && ours.some(x => !x.disabled))) problems.push(`webhooks: the endpoint ${e.id} is disabled — enable it, or Dodo sends nothing`);
        if (!events.length) {
          out.notes.push(`the endpoint ${e.id} has no event list, which Dodo may treat as "send everything" — tick the ${dodo.WEBHOOK_EVENTS.length} events in SETUP.md section 6 so it is certain`);
          continue;
        }
        const missingUsed = dodo.WEBHOOK_EVENTS_USED.filter(t => !events.includes(t));
        const missingOther = dodo.WEBHOOK_EVENTS.filter(t => !dodo.WEBHOOK_EVENTS_USED.includes(t) && !events.includes(t));
        if (missingUsed.length) problems.push(`webhooks: the endpoint ${e.id} is not sent ${missingUsed.join(', ')} — tick them${missingUsed.includes('payment.succeeded') ? '; without payment.succeeded no purchase reaches an account' : ''}`);
        if (missingOther.length) out.notes.push(`the endpoint ${e.id} is not sent ${missingOther.join(', ')} — the server does not act on these yet, but tick them so they show in Dodo's delivery history`);
      }
    }
  }
  out.lastReceived = await opsRow(env, 'webhook_ok');
  out.lastOtherBusiness = await opsRow(env, 'webhook_other_business');
  return out;
}

async function opsRow(env, key) {
  const r = await env.DB.prepare('SELECT at, detail, n FROM ops_state WHERE key = ?').bind(key).first().catch(() => null);
  return r ? { at: new Date(r.at).toISOString(), what: r.detail, count: r.n } : null;
}

// Payments Dodo took in the last 30 days whose buyer no account follows: the
// customer paid and sees nothing. Read only. Each row says whether the
// "Link" action can prove whose it is (an open checkout this Worker made).
async function unlinkedPayments(env) {
  const since = Date.now() - 30 * 86400000;
  const listed = await dodo.listSucceededPayments(env, since);
  if (!listed.items) return { ok: false, reason: `Dodo would not list payments (HTTP ${listed.status})` };
  const out = [];
  for (const p of listed.items) {
    const customerId = p.customer && p.customer.customer_id;
    // Refunded or disputed: dealt with already, nothing to link.
    if (!linkable(p)) continue;
    if (!customerId || await customerLinked(env, customerId)) continue;
    const nonce = p.metadata && typeof p.metadata.rc === 'string' ? p.metadata.rc : null;
    const row = nonce && /^[a-f0-9]{32}$/.test(nonce)
      ? await env.DB.prepare(
        'SELECT c.session_id, a.email FROM checkouts c LEFT JOIN accounts a ON a.uid = c.uid WHERE c.nonce = ?'
      ).bind(nonce).first()
      : null;
    const problem = await env.DB.prepare('SELECT reason, detail, at FROM link_problems WHERE payment_id = ?')
      .bind(p.payment_id).first().catch(() => null);
    // Handled, but its customer is not the one the account follows: two first
    // purchases side by side, whether or not its line above was dismissed.
    let reason = problem ? LINK_REASONS[problem.reason] || problem.reason : null;
    let detail = problem ? problem.detail : null;
    if (!problem) {
      const seen = await env.DB.prepare(
        'SELECT l.customer_id FROM purchases p LEFT JOIN links l ON l.uid = p.uid WHERE p.payment_id = ?'
      ).bind(p.payment_id).first().catch(() => null);
      if (seen) {
        reason = LINK_REASONS.second_customer;
        detail = `the account follows ${seen.customer_id || 'another customer'}; this payment is on ${customerId}`;
      }
    }
    out.push({
      payment: p.payment_id, at: p.created_at, amount: (p.total_amount || 0) / 100, currency: p.currency,
      buyerEmail: (p.customer && p.customer.email) || null,
      // Who the open checkout says it belongs to. Linking without an email
      // works only when this is set and the checkout session matches.
      checkoutAccount: row ? row.email || '(account without an email)' : null,
      sessionMatches: row ? row.session_id === p.checkout_session_id : null,
      problem: reason,
      detail,
      refund: p.refund_status || null,
      subscription: Boolean(p.subscription_id),
    });
  }
  return { ok: true, since: new Date(since).toISOString(), payments: out };
}

// The admin "Link" action for one payment Dodo says succeeded.
// Without an email it runs exactly the webhook's checks (an open checkout
// this Worker made, for the same session), so it can only do what the
// webhook would have done. With an email (when the checkout record is gone)
// it links the buyer to that Roughcut account only if no account follows
// this buyer, the account follows no other buyer, and the email on Dodo's
// customer is the account's email; `force` lifts only that last check, for
// a customer who has written from their Google address with the receipt.
async function adminLink(env, paymentId, email, force) {
  const p = await dodo.getPayment(env, paymentId);
  if (!p) return { ok: false, reason: 'Dodo has no such payment in this mode' };
  if (p.unavailable) return { ok: false, reason: 'Dodo could not be asked — try again in a minute' };
  if (p.status !== 'succeeded') return { ok: false, reason: `the payment is ${p.status || 'not finished'}, not succeeded` };
  if (!linkable(p)) return { ok: false, reason: LINK_REASONS.refunded };
  const customerId = p.customer && p.customer.customer_id;
  if (!customerId) return { ok: false, reason: 'the payment names no customer' };
  const already = await env.DB.prepare('SELECT a.email FROM links l LEFT JOIN accounts a ON a.uid = l.uid WHERE l.customer_id = ?')
    .bind(customerId).first();
  if (already) return { ok: true, already: true, account: already.email || null };

  if (!email) {
    const r = await linkFromPayment(env, p, customerId, 'admin');
    if (r === 'linked') {
      await recordSubscriptionOf(env, p, customerId);
      return { ok: true, linked: true };
    }
    return { ok: false, reason: LINK_REASONS[r] || r };
  }
  const want = String(email).trim().toLowerCase();
  const { results: accts } = await env.DB.prepare('SELECT uid, email FROM accounts WHERE lower(email) = ? LIMIT 3').bind(want).all();
  if (!accts || !accts.length) return { ok: false, reason: `no Roughcut account has signed in as ${want}` };
  // An address that moved to another Google account leaves two rows. Which
  // one the customer uses today cannot be told from here, and a wrong guess
  // gives their credits to someone else.
  if (accts.length > 1) {
    return { ok: false, reason: `${accts.length} Roughcut accounts have signed in as ${want}, so this page cannot tell which one is the customer's. Nothing was linked. Refund this payment in Dodo and ask the customer to buy again from Roughcut while signed in with the Google account they use now. If it is a Starter, Standard or Pro payment, also cancel its subscription in Dodo (Subscriptions → that subscription → Cancel), or it renews next month` };
  }
  const acct = accts[0];
  const prior = await env.DB.prepare('SELECT customer_id FROM links WHERE uid = ?').bind(acct.uid).first();
  if (prior) {
    // Recorded like two first purchases side by side, so the row and its
    // line show both customer ids and keep the reason after Dismiss.
    await linkProblem(env, p.payment_id, 'second_customer', `the account follows ${prior.customer_id}; this payment is on ${customerId}`);
    return { ok: false, reason: `${LINK_REASONS.second_customer}. The account follows ${prior.customer_id}; this payment is on ${customerId}` };
  }
  const buyer = String((p.customer && p.customer.email) || '').trim().toLowerCase();
  // "Link anyway" names the email it was shown for, so a changed email is
  // checked again rather than waved through.
  if (buyer !== want && String(force).trim().toLowerCase() !== want) {
    return { ok: false, needsForce: true,
      reason: `the payment was made as ${buyer || 'no email'}, not ${want}. Link anyway only if the customer wrote from ${want} with this payment's receipt` };
  }
  await link(env, acct.uid, customerId, 'admin');
  await env.DB.prepare(
    'INSERT OR IGNORE INTO purchases (payment_id, subscription_id, customer_id, uid, created_at) VALUES (?1, ?2, ?3, ?4, ?5)'
  ).bind(p.payment_id, p.subscription_id || null, customerId, acct.uid, Date.now()).run();
  const nonce = p.metadata && p.metadata.rc;
  if (typeof nonce === 'string' && /^[a-f0-9]{32}$/.test(nonce)) {
    await env.DB.prepare('DELETE FROM checkouts WHERE nonce = ?').bind(nonce).run();
  }
  await purchaseLinked(env, p.payment_id, 'admin');
  await recordSubscriptionOf(env, p, customerId);
  return { ok: true, linked: true, account: acct.email };
}

// The admin page shows these in place of the codes.
const LINK_REASONS = {
  already_linked: 'already linked',
  no_customer: 'the payment names no customer',
  no_checkout_tag: 'the payment did not come through a Roughcut checkout — link it by the customer\'s email',
  checkout_record_gone: 'the checkout record is gone (kept 30 days) — link it by the customer\'s email',
  checkout_session_mismatch: 'the payment went through a different checkout than the one Roughcut opened — link it by email only after checking with the customer',
  checkout_without_account: 'the checkout has no account — link it by the customer\'s email',
  second_customer: 'the account already follows another Dodo customer — ask Dodo support to merge the two customers (both ids are shown with it). It stays under "Paid but not linked" until they do',
  refunded: 'the payment was refunded or disputed — nothing to link',
  unavailable: 'Dodo could not be asked — try again in a minute',
};

async function statsJson(env) {
  // Signed-in accounts with a free count this month. The old per-install keys
  // (free:<hash>) do not match, so the cut-over month is not counted twice.
  const [daily, freeUsers, stranded] = await Promise.all([
    env.DB.prepare(`SELECT day, calls, paid_calls, hits, in_tokens, out_tokens, free_credits, paid_credits
                    FROM daily_spend ORDER BY day DESC LIMIT 400`).all(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM usage WHERE key LIKE 'free:u:%' AND key LIKE '%' || ?1").bind(monthKey()).first(),
    // Purchases made under a second Dodo customer for an account that already
    // follows another one (see link()). Each needs merging by hand in Dodo.
    env.DB.prepare(`SELECT COUNT(*) AS n FROM purchases p JOIN links l ON l.uid = p.uid
                    WHERE p.customer_id != l.customer_id`).first().catch(() => null),
  ]);

  const rows = (daily.results || []).map(r => {
    const p = priceOn(r.day);
    return {
      day: r.day, calls: (r.calls || 0) + (r.paid_calls || 0), hits: r.hits || 0,
      in_tokens: r.in_tokens || 0, out_tokens: r.out_tokens || 0,
      free_credits: r.free_credits || 0, paid_credits: r.paid_credits || 0,
      cost: ((r.in_tokens || 0) * p.in + (r.out_tokens || 0) * p.out) / 1e6,
    };
  });
  const sum = (list, f) => list.reduce((a, r) => a + r[f], 0);
  const month = rows.filter(r => r.day.startsWith(monthKey()));
  const today = rows.find(r => r.day === dayKey()) || { calls: 0, hits: 0, cost: 0, free_credits: 0, paid_credits: 0 };

  return new Response(JSON.stringify({
    today: { ...today, cap: (dailyCap(env, 'free') || 0) + (dailyCap(env, 'paid') || 0) },
    month: { key: monthKey(), freeUsers: freeUsers ? freeUsers.n : 0, cost: sum(month, 'cost') },
    strandedPurchases: stranded ? stranded.n : 0,
    payments: await paymentHealth(env),
    health: await serviceHealth(env),
    allTime: { calls: sum(rows, 'calls'), hits: sum(rows, 'hits'), cost: sum(rows, 'cost') },
    daily: rows.slice(0, 30),
    freeCredits: FREE_CREDITS,
    fps: VIDEO_FPS,
  }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

// For the admin page: is the webhook arriving, are purchases reaching their
// accounts, and which ones did not. Nulls until migrations/0010 has run.
async function paymentHealth(env) {
  const [problems, open] = await Promise.all([
    env.DB.prepare('SELECT payment_id, reason, detail, at FROM link_problems WHERE dismissed_at IS NULL ORDER BY at DESC LIMIT 50').all().catch(() => null),
    env.DB.prepare('SELECT COUNT(*) AS n FROM checkouts WHERE session_id IS NOT NULL AND created_at > ?')
      .bind(Date.now() - 86400000).first().catch(() => null),
  ]);
  return {
    ready: Boolean(problems),
    lastWebhook: await opsRow(env, 'webhook_ok'),
    lastOtherBusiness: await opsRow(env, 'webhook_other_business'),
    lastLinked: await opsRow(env, 'purchase_linked'),
    lastLinkedWithoutWebhook: await opsRow(env, 'purchase_linked_without_webhook'),
    problems: problems ? (problems.results || []).map(r => ({
      payment: r.payment_id, reason: LINK_REASONS[r.reason] || r.reason, detail: r.detail || null,
      at: new Date(r.at).toISOString() })) : [],
    openCheckouts24h: open ? open.n : null,
  };
}

// For the admin page: calls refused for an extension ID the server does not
// allow (noteUnknownExtension), and Gemini refusing for billing or limits
// (noteGeminiLimit). ready is false until migrations/0010 has run.
async function serviceHealth(env) {
  const [rows, read] = await Promise.all([
    env.DB.prepare(
      "SELECT key, at, detail, n FROM ops_state WHERE key IN ('unknown_extension', 'gemini_limit', 'gemini_limit_day')"
    ).all().catch(() => null),
    // The last new video Gemini read and we stored (recordAnalysis). The cron
    // keeps a day of these, which covers the 24 hours the Gemini warning
    // looks back.
    env.DB.prepare('SELECT MAX(created_at) AS at FROM analyses').first().catch(() => null),
  ]);
  const row = (key) => {
    const r = rows && (rows.results || []).find(x => x.key === key);
    return r ? { at: new Date(r.at).toISOString(), what: r.detail, count: r.n } : null;
  };
  const ext = row('unknown_extension');
  // The row keeps only the last refused ID. Once that ID is on the list (and
  // deployed), its calls work, so the page stops warning about it.
  if (ext) ext.allowedNow = allowedOrigin(`chrome-extension://${ext.what}`, env);
  return {
    ready: Boolean(rows),
    unknownExtension: ext,
    geminiLimit: row('gemini_limit'),
    // what is the UTC day the count belongs to.
    geminiLimitDay: row('gemini_limit_day'),
    // A new video read after the last refusal means Gemini works again.
    lastVideoRead: read && read.at ? new Date(read.at).toISOString() : null,
  };
}

// Free: Gemini's countTokens reports what a request would cost without running it.
async function countVideoTokens(videoId, endSec, apiKey, fps, model) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:countTokens?key=${apiKey}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(30000),
      body: JSON.stringify({ generateContentRequest: {
        model: `models/${model}`,
        contents: [{ parts: [
          { text: ANALYSIS_PROMPT },
          { fileData: { mimeType: 'video/mp4', fileUri: `https://www.youtube.com/watch?v=${videoId}` },
            videoMetadata: { startOffset: '0s', endOffset: `${endSec}s`, ...(fps ? { fps } : {}) } },
        ] }],
        generationConfig: { mediaResolution: 'MEDIA_RESOLUTION_LOW' },
      } }) }
  );
  const body = await res.json().catch(() => ({}));
  // The message is what tells a video Google cannot open from a request it
  // refused for another reason. It only reaches logs and /admin/count.
  // status is Gemini's own (RESOURCE_EXHAUSTED, INVALID_ARGUMENT, …).
  if (!res.ok) {
    const message = body && body.error && typeof body.error.message === 'string' ? body.error.message.slice(0, 300) : null;
    const status = body && body.error && typeof body.error.status === 'string' ? body.error.status : null;
    return { error: res.status, status, message };
  }
  return { totalTokens: body.totalTokens, byModality: body.promptTokensDetails || null };
}

// ── Counters (D1) ────────────────────────────────────────────────────────────

function monthKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function nextMonthStart() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

// The UTC day of `ms` (default now). Read from Date.now() so a test that
// moves the clock moves the day with it.
function dayKey(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

// When dayKey() next changes, and with it the daily caps.
function nextDayStart() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

// Free and paid calls draw on separate daily budgets, so free-tier abuse can
// use up the free budget but never lock out paying customers.
function dailyCap(env, pool = 'free') {
  const cap = Number(pool === 'paid' ? env.DAILY_PAID_CAP : env.DAILY_CALL_CAP);
  // Fail closed. A missing or malformed value used to read as "no cap at all",
  // so one bad deploy silently removed the only global bound on spend.
  return Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : null;
}

// Claims n units against a monthly limit and returns the new count, or null
// when that would pass the limit. The conditional upsert makes claiming and
// checking one indivisible step, so concurrent callers cannot all win.
async function reserve(env, prefix, limit, n = 1) {
  if (n > limit) return null;
  const row = await env.DB.prepare(
    `INSERT INTO usage (key, count, updated_at) VALUES (?1, ?4, ?2)
     ON CONFLICT(key) DO UPDATE SET count = count + ?4, updated_at = ?2
     WHERE usage.count + ?4 <= ?3
     RETURNING count`
  ).bind(`${prefix}:${monthKey()}`, Date.now(), limit, n).first();
  return row ? row.count : null;
}

async function refund(env, prefix, n = 1) {
  await env.DB.prepare('UPDATE usage SET count = MAX(0, count - ?3), updated_at = ?1 WHERE key = ?2')
    .bind(Date.now(), `${prefix}:${monthKey()}`, n).run();
}

// true when a slot was taken, false at the cap, 'unset' when the cap is
// missing (which refuses, like the cap).
async function reserveDaily(env, day, pool = 'free') {
  const cap = dailyCap(env, pool);
  if (cap === null) return 'unset';
  const col = pool === 'paid' ? 'paid_calls' : 'calls';
  const row = await env.DB.prepare(
    `INSERT INTO daily_spend (day, ${col}) VALUES (?1, 1)
     ON CONFLICT(day) DO UPDATE SET ${col} = ${col} + 1
     WHERE daily_spend.${col} < ?2
     RETURNING ${col}`
  ).bind(day, cap).first();
  return Boolean(row);
}

async function recordTokens(env, day, meter) {
  if (!meter || (!meter.in && !meter.out)) return;
  await env.DB.prepare(
    `INSERT INTO daily_spend (day, calls, in_tokens, out_tokens) VALUES (?1, 0, ?2, ?3)
     ON CONFLICT(day) DO UPDATE SET in_tokens = in_tokens + ?2, out_tokens = out_tokens + ?3`
  ).bind(day, meter.in, meter.out).run();
}

async function bumpHit(env) {
  await env.DB.prepare(
    `INSERT INTO daily_spend (day, calls, hits) VALUES (?1, 0, 1)
     ON CONFLICT(day) DO UPDATE SET hits = hits + 1`
  ).bind(dayKey()).run();
}

async function refundDaily(env, day, pool = 'free') {
  const col = pool === 'paid' ? 'paid_calls' : 'calls';
  await env.DB.prepare(`UPDATE daily_spend SET ${col} = ${col} - 1 WHERE day = ? AND ${col} > 0`)
    .bind(day).run();
}

// A refund that throws must not mask the original failure, and a failed refund
// only ever over-counts — which costs a user a credit, not the owner a bill.
async function release(fns) {
  const results = await Promise.allSettled(fns.map(fn => fn()));
  for (const r of results) {
    if (r.status === 'rejected') console.error('refund failed', r.reason && r.reason.message);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function underEdgeLimit(env, ip) {
  if (!env.RATE_LIMITER) {
    console.error('RATE_LIMITER binding missing — edge throttle disabled');
    return true;
  }
  const { success } = await env.RATE_LIMITER.limit({ key: ip });
  return success;
}

function allowlist(env) {
  return String(env.ALLOWED_EXTENSION_IDS || '')
    .split(',').map(s => s.trim()).filter(Boolean)
    .map(id => `chrome-extension://${id}`);
}

function allowedOrigin(origin, env) {
  return allowlist(env).includes(origin);
}

// Compares the admin password without leaking, through timing, how much of
// a guess was right.
function sameSecret(a, b) {
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

// Unsalted on purpose: the Worker and the operator's shell script must both be
// able to compute it, and its only job is to match a tombstone. A Google sub is
// a 21-digit random number, so the digest cannot be walked back to the person.
async function sha256Hex(value) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// IP_SALT is a historical name. It salts install hashes and synthesis fail
// keys; no IP address is hashed or stored.
async function digest(env, purpose, value) {
  const data = new TextEncoder().encode(`${env.IP_SALT || 'salt'}:${purpose}:${value}`);
  const d = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(d)].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ISPs delegate a whole /64 to a single customer, so keying the edge throttle
// on the full IPv6 address would let one household step past it address by
// address.
function ipBucket(ip) {
  if (!ip.includes(':')) return ip;
  const bare = ip.split('%')[0];
  const [head, tail] = bare.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? null : (tail ? tail.split(':') : []);
  const groups = t === null ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  if (groups.length < 4) return bare;
  return groups.slice(0, 4).map(g => (parseInt(g, 16) || 0).toString(16)).join(':');
}

function corsHeaders(origin, env) {
  if (!allowedOrigin(origin, env)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function preflight(origin, env, ctx) {
  if (!allowedOrigin(origin, env)) {
    ctx.waitUntil(noteUnknownExtension(env, origin));
    return new Response(null, { status: 403 });
  }
  return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
}

function json(payload, status, origin, env, extra) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...corsHeaders(origin, env), ...(extra || {}) },
  });
}
