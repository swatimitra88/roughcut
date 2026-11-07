import * as api from './lib/api.js';
import * as auth from './lib/auth.js';
import { updateLibraryEntry } from './lib/library.js';
import { removeFromQueue } from './lib/collections.js';

// Chrome only injects content scripts into pages loaded after install or
// update, so a YouTube tab that was already open showed nothing until the
// user refreshed it — which, right after installing, reads as "broken".
// A Chrome or shared-module update changes nothing for the running copies,
// and a tab that loaded after install already has the manifest's copy, so
// each tab is asked first and only one with no live copy gets another.
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'install' && reason !== 'update') return;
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
    case 'ANALYZE':            return api.analyze(msg.videoId, { durationSec: msg.durationSec, hotspots: msg.hotspots });
    // The popup's batch action. No player is open, so the server measures the
    // length itself and settles the credit afterwards.
    case 'SUMMARIZE_WITH_URL': return summarizeQueued(msg.videoId, msg.entry);
    case 'SYNTHESIZE':         return synthesize(msg.entries);
    case 'GET_ACCOUNT':        return api.getAccount();
    case 'REFRESH_ACCOUNT':    return api.refreshAccount();
    case 'CHECKOUT':           return startCheckout(msg.plan);
    case 'OPEN_PORTAL':        return openPortal();
    case 'SIGN_IN':            return auth.signIn({ interactive: true });
    case 'SIGN_OUT':           return auth.signOut();
    case 'OPEN_TAB':           return openHandoffTab(msg.url);
    case 'OPEN_PLANS':         return openPopupTab('plans');
    case 'OPEN_OPTIONS':       return openPopupTab('');
    default:                   throw new Error('UNKNOWN_MESSAGE_TYPE');
  }
}

// The popup often closes while a batch is running, and the reply then lands in
// a context that no longer exists. The credit is spent either way, so the
// result is written here, where nothing can go away mid-request.
async function summarizeQueued(videoId, entry) {
  const res = await api.analyze(videoId);
  if (res?.error || !res?.summary) return res;
  try {
    await updateLibraryEntry(entry && entry.videoId ? entry : { videoId }, {
      summary: res.summary, chapters: res.chapters || [], clips: res.clips || [], model: res.model,
    });
    await removeFromQueue(videoId);
  } catch (err) {
    console.error('library write failed', videoId, err && err.message);
  }
  return res;
}

// A combine takes long enough that the popup asking for it often closes first,
// taking the reply with it, and the credit is spent either way. The result is
// kept before replying so the popup can show it the next time it opens.
async function synthesize(entries) {
  const res = await api.synthesize(entries);
  if (!res?.error && res?.synthesis) {
    const sources = (Array.isArray(entries) ? entries : [])
      .map(e => ({ videoId: e?.videoId, title: e?.title, channel: e?.channel }));
    await chrome.storage.local
      .set({ last_synthesis: { synthesis: res.synthesis, sources, at: Date.now(), seen: false } })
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
// who can take it to their next browser. The sign-in happens here rather than
// as a screen of its own: one click still gets them to the payment page.
async function startCheckout(plan) {
  let res = await api.checkout(plan);
  if (res.error === 'AUTH_REQUIRED' || res.error === 'AUTH_EXPIRED') {
    const signedIn = await auth.signIn({ interactive: true });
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
    const signedIn = await auth.signIn({ interactive: true });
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
