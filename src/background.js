import * as api from './lib/api.js';
import * as auth from './lib/auth.js';
import { updateLibraryEntry } from './lib/library.js';
import { removeFromQueue } from './lib/collections.js';
import { currentOwner, keyFor } from './lib/owner.js';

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
    case 'ANALYZE':            return analyzeTracked(msg.videoId, { durationSec: msg.durationSec, hotspots: msg.hotspots }, msg.entry);
    // The popup's batch action. No player is open, so the server measures the
    // length itself and settles the credit afterwards.
    case 'SUMMARIZE_WITH_URL': return summarizeQueued(msg.videoId, msg.entry);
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
  libraryWrites = libraryWrites.then(() => updateLibraryEntry(entry && entry.videoId ? entry : { videoId }, {
    summary: res.summary, chapters: res.chapters || [], clips: res.clips || [], model: res.model,
    coveredSec: res.coveredSec || null,
  }, owner)).catch(err => console.error('library write failed', videoId, err && err.message));
  return libraryWrites;
}

let inFlight = 0;
let overlapped = false;

async function analyzeTracked(videoId, opts, entry) {
  // Every analysis needs a Google session. Without one nothing is shown as
  // running and the server is not asked: it would only say the same thing.
  if (!await api.getSession()) return { error: 'SIGNIN_REQUIRED', charged: 0 };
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

// The popup often closes while a batch is running, and the reply then lands in
// a context that no longer exists. The credit is spent either way, so the
// result is written here, where nothing can go away mid-request.
async function summarizeQueued(videoId, entry) {
  const owner = await currentOwner();
  const res = await analyzeTracked(videoId, {}, entry);
  if (res?.error || !res?.summary) return res;
  await removeFromQueue(videoId, owner).catch(err => console.error('queue update failed', videoId, err && err.message));
  return res;
}

// A combine takes long enough that the popup asking for it often closes first,
// taking the reply with it, and the credit is spent either way. The result is
// kept before replying so the popup can show it the next time it opens.
async function synthesize(entries) {
  // A combine is charged like an analysis, so it needs the same session.
  if (!await api.getSession()) return { error: 'SIGNIN_REQUIRED', charged: 0 };
  const owner = await currentOwner();
  let res = await api.synthesize(entries);
  if (await renewedAfter(res)) res = await api.synthesize(entries);
  if (!res?.error && res?.synthesis) {
    const sources = (Array.isArray(entries) ? entries : [])
      .map(e => ({ videoId: e?.videoId, title: e?.title, channel: e?.channel }));
    await chrome.storage.local
      .set({ [keyFor('last_synthesis', owner)]: { synthesis: res.synthesis, sources, at: Date.now(), seen: false } })
      .catch(() => {});
  }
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
