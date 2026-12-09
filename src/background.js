import * as api from './lib/api.js';
import * as auth from './lib/auth.js';
import { updateLibraryEntry } from './lib/library.js';
import { isQueued } from './lib/collections.js';
import { currentOwner, keyFor, GUEST } from './lib/owner.js';
import { saveOverview, findOverview, overviewKey } from './lib/overviews.js';

// Chrome only injects content scripts into pages loaded after install or
// update, so a YouTube tab that was already open showed nothing until the
// user refreshed it — which, right after installing, reads as "broken".
// A Chrome or shared-module update changes nothing for the running copies,
// and a tab that loaded after install already has the manifest's copy, so
// each tab is asked first and only one with no live copy gets another.
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'install' && reason !== 'update') return;
  // A first install opens the welcome page once: it says that the free
  // credits need a Google sign-in, offers it, and points to YouTube.
  if (reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#welcome') }).catch(() => {});
  const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' }).catch(() => []);
  for (const tab of tabs) {
    try {
      const [probe] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => typeof window.__roughcutAlive === 'function' && window.__roughcutAlive(),
      });
      if (probe?.result === true) continue;
      await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['sidebar.css'] });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['dist/content.js'] });
    } catch { /* discarded or not-yet-loaded tab: it gets the script on its next load */ }
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg).then(sendResponse).catch(err => sendResponse({ error: err.message }));
  return true;
});

async function handleMessage(msg) {
  switch (msg.type) {
    case 'ANALYZE':            return analyzeTracked(msg.videoId, { durationSec: msg.durationSec, priced: msg.priced, hotspots: msg.hotspots }, msg.entry);
    case 'SUMMARIZE_BATCH':    return startBatch(msg.entries);
    case 'BATCH_FORGET':       return forgetBatchItems(msg.ids);
    case 'SYNTHESIZE':         return synthesize(msg.entries);
    case 'GET_ACCOUNT':        return accountView(await api.getAccount());
    case 'REFRESH_ACCOUNT':    return accountView(await api.refreshAccount());
    case 'CHECKOUT':           return startCheckout(msg.plan);
    case 'OPEN_PORTAL':        return openPortal();
    case 'SIGN_IN':            return ensureSignedIn();
    case 'SIGN_IN_PENDING':    return Boolean(signingIn);
    case 'SIGN_OUT':           return auth.signOut();
    case 'OPEN_TAB':           return openHandoffTab(msg.url);
    case 'OPEN_PLANS':         return openPopupTab('plans');
    case 'OPEN_OPTIONS':       return openPopupTab('');
    default:                   throw new Error('UNKNOWN_MESSAGE_TYPE');
  }
}

// The stored account and the session token are two writes, and a worker
// stopped between them leaves an account that says signed in with no token
// behind it. The token decides, since it is what the server sees. Whether this
// build can sign in at all travels along, so a page never offers a button that
// can only fail.
async function accountView(acct) {
  const token = await api.getSession();
  return { ...acct, signedIn: Boolean(acct && acct.signedIn && token), signInAvailable: auth.signInConfigured() };
}

// An extension API call resets the worker's idle timer, which otherwise ends
// an idle worker after 30 seconds: a long video's request, or someone taking
// their time on Google's account chooser, outlasts that.
function keepAwake() {
  const timer = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000);
  return () => clearInterval(timer);
}

// One Google window at a time. The sidebar, the popup and a checkout can all
// ask at once, and each would otherwise open its own; every caller shares the
// one that is open.
let signingIn = null;
let renewing = null;

function ensureSignedIn() {
  if (!signingIn) signingIn = signInOnce().finally(() => { signingIn = null; });
  return signingIn;
}

async function signInOnce() {
  if (renewing) {
    const renewed = await renewing;
    if (renewed && renewed.ok) return renewed;
  }
  if (await api.getSession()) {
    let acct = await api.getAccount();
    // A token whose account record says signed out is a write the worker never
    // finished. The server settles which half is true; if it refuses the
    // token, post() drops it and this falls through to asking.
    if (!acct.signedIn) acct = await api.refreshAccount();
    if (await api.getSession()) return { ok: true, email: acct.email || null };
  }
  if (!auth.signInConfigured()) return { error: 'SIGNIN_UNAVAILABLE' };
  // The server refused a session this browser held, so this person has signed
  // in before. Their Google session usually outlives ours: try without a
  // window first. Called directly, not through renewSilently(), which would
  // hand back this very promise.
  if ((await api.getAccount()).renewHint && Date.now() - silentFailedAt > SILENT_RETRY_MS) {
    const renewed = await trySilent();
    if (renewed && renewed.ok) return renewed;
  }
  const release = keepAwake();
  try {
    return await auth.signIn({ interactive: true });
  } finally {
    release();
  }
}

// Sessions last 60 days, and the Google session behind one usually outlives
// it, so a refused token can most often be replaced without asking anyone.
// Silent means no window: when Google wants a click this fails, and the
// person is asked the normal way.
function renewSilently() {
  if (signingIn) return signingIn;
  return trySilent();
}

// A refused run tries silently and then asks; the ask must not try silently a
// second time straight after.
const SILENT_RETRY_MS = 60 * 1000;
let silentFailedAt = 0;
function trySilent() {
  if (!renewing) {
    renewing = (async () => {
      // Only the person whose session lapsed, and never a deleted account.
      const hint = (await api.getAccount()).renewHint;
      if (!hint) return { error: 'SIGNIN_FAILED' };
      return auth.signIn({ interactive: false, loginHint: hint });
    })()
      .then((r) => { if (!r || !r.ok) silentFailedAt = Date.now(); return r; })
      .finally(() => { renewing = null; });
  }
  return renewing;
}

// True when a call refused for an expired session is worth one more try. A
// second refusal is the answer; nothing here loops.
async function renewedAfter(res) {
  if (!res || res.error !== 'SIGNIN_REQUIRED' || !res.authExpired || res.accountDeleted) return false;
  // post() drops a refused token, so one that is present now was put there by
  // a renewal that finished while this call was out.
  if (await api.getSession()) return true;
  const renewed = await renewSilently();
  return Boolean(renewed && renewed.ok);
}

// Analyses in flight, for the popup. A run started from a tab's panel was
// visible nowhere but that tab, so the popup opened mid-run said "No summaries
// yet" over two that were being made. Session storage empties with the
// browser; each entry is stamped so one a shut-down worker never cleared is
// ignored. Writes are queued, since two runs can start or finish together.
const RUNNING_KEY = 'running';
let runningWrites = Promise.resolve();
function markRunning(videoId, entry, on, owner = null) {
  runningWrites = runningWrites.then(async () => {
    const { [RUNNING_KEY]: running = {} } = await chrome.storage.session.get(RUNNING_KEY);
    if (on) {
      running[videoId] = {
        // Listed only in the popup of the account that started it.
        videoId, startedAt: Date.now(), owner,
        title: entry?.title || '', channel: entry?.channel || '',
        thumbnail: entry?.thumbnail || '', url: entry?.url || `https://www.youtube.com/watch?v=${videoId}`,
      };
    } else {
      delete running[videoId];
    }
    await chrome.storage.session.set({ [RUNNING_KEY]: running });
  }).catch(() => { /* the indicator is a courtesy; the analysis does not depend on it */ });
  return runningWrites;
}

// Every result is written to the library here, before the reply goes out:
// this context outlives the tab or popup that asked, so a tab closed mid-run
// still keeps what was paid for. Writes are queued — the library is one
// stored object, and two runs finishing together each read it, add their
// video and write it back, so unqueued the second write erased the first.
let libraryWrites = Promise.resolve();
function keepResult(videoId, entry, res, owner) {
  // The video's length goes with how much of it was read, so the library can
  // say "First 3h of 4h 17m" without a player to ask.
  const durationSec = res.durationSec || entry?.durationSec || null;
  libraryWrites = libraryWrites.then(() => updateLibraryEntry(entry && entry.videoId ? entry : { videoId }, {
    summary: res.summary, chapters: res.chapters || [], clips: res.clips || [], model: res.model,
    coveredSec: res.coveredSec || null, ...(durationSec ? { durationSec } : {}),
  }, owner)).catch(err => console.error('library write failed', videoId, err && err.message));
  return libraryWrites;
}

let inFlight = 0;
let overlapped = false;

// `expectOwner` is set by a batch: it spends only for the account that started
// it, so a run that finds someone else signed in is not sent at all.
async function analyzeTracked(videoId, opts, entry, expectOwner = null) {
  // Every analysis needs a Google session. Without one nothing is shown as
  // running and the server is not asked: it would only say the same thing.
  if (!await api.getSession()) return { error: 'SIGNIN_REQUIRED', charged: 0 };
  if (expectOwner && await currentOwner() !== expectOwner) return { error: 'ACCOUNT_CHANGED', charged: 0 };
  await markRunning(videoId, entry, true, await currentOwner().catch(() => null));
  if (++inFlight > 1) overlapped = true;
  const release = keepAwake();
  let res;
  try {
    let token = await api.getSession();
    // The account asking. Someone may sign out or switch accounts during a
    // long read; the result still goes to the library of the one who paid.
    const owner = await currentOwner();
    res = await api.analyze(videoId, opts);
    if (await renewedAfter(res)) {
      // A renewal can land on a sign-in someone else started meanwhile.
      if (expectOwner && await currentOwner() !== expectOwner) return { error: 'ACCOUNT_CHANGED', charged: 0 };
      token = await api.getSession();
      res = await api.analyze(videoId, opts);
    }
    if (res && !res.error && res.summary) {
      await keepResult(videoId, entry, res, owner);
      // The server now holds this video as paid for by the account that asked.
      await api.markOwned(videoId, token).catch(() => {});
    }
    return res;
  } finally {
    release();
    await markRunning(videoId, null, false);
    // A paid balance in a reply is the figure at the moment of that debit, so
    // when runs overlap the reply that lands last can carry the older, higher
    // one; a refund is not reported at all. Re-read the balance once the last
    // of them is done.
    if (--inFlight === 0) {
      const settle = overlapped || Boolean(res && res.error);
      overlapped = false;
      if (settle && res && res.account && res.account.linked) api.refreshAccount().catch(() => {});
    }
  }
}

// ── Batch: several saved videos summarized from the popup ───────────────────
// Chrome closes the popup at the first click anywhere else, and a batch of
// long videos takes minutes, so the list is handed over once and worked
// through here. Its state lives in session storage, one record per account
// (`batch:<owner>`), so a popup opened at any point shows each video's status
// and ticks again whatever is left over, also after a checkout tab:
//   { owner, startedAt, outOfCredits, stop, items: [{ videoId, title, …,
//     durationSec, status, needed, error }] }
// status: waiting → running → done | needs (credits) | failed | stopped.
const BATCH = 'batch';
const MAX_BATCH = 300;
const ID_RE = /^[A-Za-z0-9_-]{5,24}$/;
const ACTIVE = new Set(['waiting', 'running']);
const isActive = (it) => ACTIVE.has(it.status);
const PAYWALL = new Set(['LIMIT_REACHED', 'NO_CREDITS']);
// Answers that stop the rest too: every later video would get the same one.
const SIGNIN_STOP = new Set(['SIGNIN_REQUIRED', 'AUTH_REQUIRED', 'AUTH_EXPIRED', 'SIGNIN_UNAVAILABLE']);

// The credits a saved video will need, when its length was saved with it.
const estimate = (it) => (it.durationSec > 0 ? api.creditsFor(it.durationSec) : null);

// A video is paid wholly from the free or wholly from the paid balance, never
// both, so refusing a long one says nothing about a shorter one next.
function canAffordOne(a) {
  return (a?.free ?? 0) >= 1 || Boolean(a?.linked && typeof a.paid === 'number' && a.paid >= 1);
}

// Only fields the popup shows, checked, since they come from page text.
function batchItem(e) {
  if (!e || !ID_RE.test(e.videoId || '')) return null;
  const str = (v) => (typeof v === 'string' ? v.slice(0, 500) : '');
  const sec = Number(e.durationSec);
  return {
    videoId: e.videoId, title: str(e.title), channel: str(e.channel), thumbnail: str(e.thumbnail), url: str(e.url),
    collectionId: typeof e.collectionId === 'string' ? e.collectionId : null,
    durationSec: Number.isFinite(sec) && sec > 0 ? Math.round(sec) : null,
    status: 'waiting',
  };
}

// Every change to a record goes through here, one at a time: the loop, the
// popup adding videos and the popup letting go of leftovers all read, change
// and write the same record. `edit` changes the record in place and returns
// it, null to delete it, or undefined to leave it as it was.
let batchWrites = Promise.resolve();
function editBatch(owner, edit) {
  const run = batchWrites.then(async () => {
    const key = keyFor(BATCH, owner);
    const { [key]: rec = null } = await chrome.storage.session.get(key);
    const next = edit(rec);
    if (next === null) await chrome.storage.session.remove(key);
    else if (next !== undefined) await chrome.storage.session.set({ [key]: next });
    await paintBadge();
  });
  batchWrites = run.catch(err => console.error('batch update failed', err && err.message));
  return batchWrites;
}

// The number of videos still to go, on the Roughcut icon, so a batch that
// runs with the popup closed is still visibly running.
chrome.action.setBadgeBackgroundColor({ color: '#10B981' }).catch(() => {});
if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: '#0B1A14' }).catch(() => {});
async function paintBadge() {
  const all = await chrome.storage.session.get(null).catch(() => ({}));
  let left = 0;
  for (const [key, rec] of Object.entries(all)) {
    if (key.startsWith(`${BATCH}:`) && Array.isArray(rec?.items)) left += rec.items.filter(isActive).length;
  }
  await chrome.action.setBadgeText({ text: left ? String(left) : '' }).catch(() => {});
}

// The loop working on each account's record, by a token of its own, so a
// loop that ends never lets go of a record a newer loop has taken.
const draining = new Map();

// Videos already in the record keep their place; a leftover pressed again
// waits again. A record with nothing running starts over with this list.
async function startBatch(entries) {
  if (!await api.getSession()) return { error: 'SIGNIN_REQUIRED' };
  const owner = await currentOwner();
  if (owner === GUEST) return { error: 'SIGNIN_REQUIRED' };
  const items = (Array.isArray(entries) ? entries : []).slice(0, MAX_BATCH).map(batchItem).filter(Boolean);
  if (!items.length) return { error: 'BAD_REQUEST' };
  const token = Symbol(owner);
  let claimed = false;
  await editBatch(owner, (rec) => {
    const next = rec && rec.items.some(isActive) ? rec : { owner, startedAt: Date.now(), items: [] };
    for (const it of items) {
      const at = next.items.findIndex(x => x.videoId === it.videoId);
      if (at >= 0 && isActive(next.items[at])) continue;
      if (at >= 0) next.items.splice(at, 1);
      next.items.push(it);
    }
    // Pressed again after a top-up or a sign-in: worth asking the server again.
    next.outOfCredits = null;
    next.stop = null;
    if (!draining.has(owner)) {
      // No loop of this background is on it, so one marked running was left
      // by a background Chrome stopped (see resumeBatches).
      for (const it of next.items) if (it.status === 'running') it.status = 'waiting';
      draining.set(owner, token);
      claimed = true;
    }
    return next;
  });
  if (claimed) drainBatch(owner, token);
  return { ok: true };
}

// The popup unticked leftovers, or cleared them: they no longer belong to
// the batch. Videos waiting or running are not the popup's to drop.
async function forgetBatchItems(ids) {
  const owner = await currentOwner();
  const drop = new Set(Array.isArray(ids) ? ids : []);
  await editBatch(owner, (rec) => {
    if (!rec) return undefined;
    rec.items = rec.items.filter(it => isActive(it) || !drop.has(it.videoId));
    return rec.items.every(it => it.status === 'done') ? null : rec;
  });
  return { ok: true };
}

async function drainBatch(owner, token) {
  const release = keepAwake();
  try {
    for (;;) {
      // Someone else signed in, or nobody is: nothing more is spent from
      // this list until its own account presses Summarize again.
      const now = await currentOwner();
      if (now !== owner) return await stopBatch(owner, token, now === GUEST ? 'signin' : 'switched');
      let item = null;
      let outOfCredits = null;
      await editBatch(owner, (rec) => {
        item = rec ? rec.items.find(it => it.status === 'waiting') || null : null;
        if (!item) {
          if (draining.get(owner) === token) draining.delete(owner);
          return rec && rec.items.every(it => it.status === 'done') ? null : undefined;
        }
        item.status = 'running';
        outOfCredits = rec.outOfCredits;
        return rec;
      });
      if (!item) return;
      const res = await runBatchItem(owner, item, outOfCredits);
      await editBatch(owner, (rec) => settleItem(rec, item, res));
    }
  } finally {
    release();
    // Only after a failure of this code itself: whatever was left is
    // stopped rather than shown as running with nothing behind it.
    await editBatch(owner, (rec) => {
      if (draining.get(owner) !== token) return undefined;
      draining.delete(owner);
      if (!rec) return undefined;
      for (const it of rec.items) if (isActive(it)) it.status = 'stopped';
      return rec;
    });
  }
}

async function runBatchItem(owner, item, outOfCredits) {
  // Deleted from the saved list meanwhile, or summarized in a tab.
  if (!await isQueued(item.videoId, owner).catch(() => false)) return { gone: true };
  // Nothing is left to pay with; only a video this account already paid for
  // is still worth asking for, since reopening it is free.
  if (outOfCredits && !(await api.getAccount()).owned.includes(item.videoId)) {
    return { error: outOfCredits, needed: estimate(item), skipped: true };
  }
  try {
    return await analyzeTracked(item.videoId, { durationSec: item.durationSec || undefined }, item, owner);
  } catch {
    return { error: 'UPSTREAM_FAILED' };
  }
}

function settleItem(rec, item, res) {
  const it = rec && rec.items.find(x => x.videoId === item.videoId);
  if (!it) return undefined;
  if (res?.gone) {
    rec.items = rec.items.filter(x => x !== it);
    return rec;
  }
  if (res?.summary) {
    it.status = 'done';
    return rec;
  }
  const code = typeof res?.error === 'string' ? res.error : 'UPSTREAM_FAILED';
  if (code === 'ACCOUNT_CHANGED' || SIGNIN_STOP.has(code)) {
    it.status = 'stopped';
    stopRest(rec, code === 'ACCOUNT_CHANGED' ? 'switched' : 'signin');
  } else if (PAYWALL.has(code)) {
    it.status = 'needs';
    it.needed = res.needed || estimate(it);
    // Refused at 1 credit, nothing is left to pay with. Refused at more, it
    // may only be longer than what is left, and a shorter one can still go.
    if (!res.skipped && !(res.needed > 1 && canAffordOne(res.account))) rec.outOfCredits = code;
  } else {
    // What the popup's row needs to say it as the panel does: whether credits
    // were used, and when a daily limit lifts.
    const why = { status: 'failed', error: code, charged: typeof res?.charged === 'number' ? res.charged : null };
    if (code === 'DAILY_LIMIT') why.resetsAt = res.resetsAt || null;
    Object.assign(it, why);
    // The server's daily limit answers every later video the same way.
    if (code === 'DAILY_LIMIT') {
      for (const x of rec.items) if (x.status === 'waiting') Object.assign(x, why, { charged: 0 });
    }
  }
  return rec;
}

function stopRest(rec, why) {
  for (const it of rec.items) if (isActive(it)) it.status = 'stopped';
  rec.stop = why;
}

function stopBatch(owner, token, why) {
  return editBatch(owner, (rec) => {
    if (draining.get(owner) === token) draining.delete(owner);
    if (!rec) return undefined;
    stopRest(rec, why);
    return rec;
  });
}

// A background stopped by Chrome mid-batch starts again on the next event
// (a popup opening is one) and picks up where the record says it was. The
// video that was in flight is asked for again; if it was paid for after all,
// reopening it is free.
async function resumeBatches() {
  const all = await chrome.storage.session.get(null).catch(() => ({}));
  const now = await currentOwner().catch(() => null);
  for (const [key, rec] of Object.entries(all)) {
    if (!key.startsWith(`${BATCH}:`) || !rec?.owner || !Array.isArray(rec.items) || !rec.items.some(isActive)) continue;
    const owner = rec.owner;
    const token = Symbol(owner);
    let claimed = false;
    await editBatch(owner, (r) => {
      if (!r || draining.has(owner)) return undefined;
      if (owner !== now) {
        stopRest(r, now === GUEST ? 'signin' : 'switched');
        return r;
      }
      for (const it of r.items) if (it.status === 'running') it.status = 'waiting';
      draining.set(owner, token);
      claimed = true;
      return r;
    });
    if (claimed) drainBatch(owner, token);
  }
  await paintBadge();
}
resumeBatches().catch(() => {});

// Combines still being made, by account and set of videos: a popup reopened
// mid-run shows nothing of it, and pressing Combine again on the same videos
// joins that run instead of paying for a second.
const combining = new Map();

// A combine takes long enough that the popup asking for it often closes first,
// taking the reply with it, and the credit is spent either way. The result is
// kept in the account's overviews before replying, so the popup can show it
// the next time it opens and list it in the library after that.
async function synthesize(entries) {
  // A combine is charged like an analysis, so it needs the same session.
  if (!await api.getSession()) return { error: 'SIGNIN_REQUIRED', charged: 0 };
  const owner = await currentOwner();
  const ids = (Array.isArray(entries) ? entries : []).map(e => e?.videoId).filter(Boolean);
  const key = `${owner}|${overviewKey(ids)}`;
  if (!combining.has(key)) combining.set(key, combineOnce(entries, ids, owner).finally(() => combining.delete(key)));
  return combining.get(key);
}

async function combineOnce(entries, ids, owner) {
  // The same videos combined before open the saved overview free. The popup
  // checks first; this holds for a popup whose list was out of date.
  const saved = await findOverview(ids, owner).catch(() => null);
  if (saved) return { synthesis: saved.data, saved: true, charged: 0 };
  let res = await api.synthesize(entries);
  if (await renewedAfter(res)) res = await api.synthesize(entries);
  if (!res?.error && res?.synthesis) await saveOverview(entries, res.synthesis, owner).catch(() => {});
  return res;
}

// Only Dodo's own pages are opened from a server reply, so a compromised or
// spoofed response cannot send someone to a lookalike payment page.
function isDodoUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && (u.hostname === 'dodopayments.com' || u.hostname.endsWith('.dodopayments.com'));
  } catch {
    return false;
  }
}

// Paying needs an account, because an entitlement has to belong to somebody
// who can take it to their next browser. Nearly everyone buying is signed in
// already, since the free videos need it too; for anyone who is not, the
// sign-in happens here rather than as a screen of its own, so one click still
// gets them to the payment page.
async function startCheckout(plan) {
  let res = await api.checkout(plan);
  if (res.error === 'AUTH_REQUIRED' || res.error === 'AUTH_EXPIRED') {
    const signedIn = await ensureSignedIn();
    if (signedIn.error) return { error: signedIn.error };
    res = await api.checkout(plan);
  }
  if (res.error === 'ALREADY_SUBSCRIBED') return openPortal();
  if (res.error) return res;
  if (!isDodoUrl(res.url)) return { error: 'BILLING_UNAVAILABLE' };
  await chrome.tabs.create({ url: res.url });
  return { ok: true };
}

async function openPortal() {
  let res = await api.portal();
  if (res.error === 'AUTH_REQUIRED' || res.error === 'AUTH_EXPIRED') {
    const signedIn = await ensureSignedIn();
    if (signedIn.error) return { error: signedIn.error };
    res = await api.portal();
  }
  if (res.error) return res;
  if (!isDodoUrl(res.url)) return { error: 'BILLING_UNAVAILABLE' };
  await chrome.tabs.create({ url: res.url });
  return { ok: true, portal: true };
}

// Only the three assistants the sidebar hands a summary to. A content script
// can be reached by page script, so this must never open an arbitrary URL.
const HANDOFF_HOSTS = new Set(['claude.ai', 'chatgpt.com', 'gemini.google.com']);

async function openHandoffTab(raw) {
  let u;
  try { u = new URL(raw); } catch { return { error: 'BAD_URL' }; }
  if (u.protocol !== 'https:' || !HANDOFF_HOSTS.has(u.hostname)) return { error: 'BAD_URL' };
  await chrome.tabs.create({ url: u.toString() });
  return { ok: true };
}

async function openPopupTab(hash) {
  await chrome.tabs.create({ url: chrome.runtime.getURL(`popup.html${hash ? `#${hash}` : ''}`) });
  return { ok: true };
}
