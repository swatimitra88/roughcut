const API_BASE = 'https://roughcut-api.roughcut-aria.workers.dev';

const INSTALL_ID_KEY = 'install_id';
const ACCOUNT_KEY = 'account';
const SESSION_KEY = 'session';
const OWNED_KEY = 'owned_videos';
const OWNED_LIST_MAX = 500;

export const FREE_CREDITS = 5;
export const MAX_VIDEO_SECONDS = 3 * 3600;
const SEGMENT_SECONDS = 1800;
const PRICE_GRACE_SECONDS = 60;

// Mirrors the server's rule so the cost can be shown before anyone clicks: one
// credit for every started 30 minutes, a minute's grace, at most six (three
// hours, as far as a video is read). The server measures the video itself and
// has the final say.
export const creditsFor = (sec) => (Number.isFinite(sec) && sec > 0
  ? Math.min(MAX_VIDEO_SECONDS / SEGMENT_SECONDS, Math.max(1, Math.ceil((sec - PRICE_GRACE_SECONDS) / SEGMENT_SECONDS)))
  : 1);

export const PLANS = [
  { id: 'starter',  name: 'Starter',     price: '$5',  per: '/mo',  credits: 20 },
  { id: 'standard', name: 'Standard',    price: '$10', per: '/mo',  credits: 50, best: true },
  { id: 'pro',      name: 'Pro',         price: '$20', per: '/mo',  credits: 120 },
  { id: 'pack',     name: 'Credit pack', price: '$6',  per: 'once', credits: 20 },
];

// Random, one per install. It no longer counts free videos, which belong to
// the Google account; the server still requires it on every call and keeps
// its checkout bookkeeping (reuse, the daily cap, a failed payment) by it.
export async function getInstallId() {
  const { [INSTALL_ID_KEY]: existing } = await chrome.storage.local.get(INSTALL_ID_KEY);
  if (existing) return existing;
  const id = crypto.randomUUID().replace(/-/g, '');
  await chrome.storage.local.set({ [INSTALL_ID_KEY]: id });
  return id;
}

export async function getAccount() {
  const { [ACCOUNT_KEY]: a, [OWNED_KEY]: owned } = await chrome.storage.local.get([ACCOUNT_KEY, OWNED_KEY]);
  // signedIn has to be seeded: without it the first paint of an already
  // signed-in person reads as signed out. While signedIn is false, `free` is
  // the monthly offer a Google account gets, not a balance anyone holds.
  const acct = a || { free: FREE_CREDITS, freeLimit: FREE_CREDITS, signedIn: false, email: null, linked: false, paid: null };
  return { ...acct, owned: acct.signedIn && Array.isArray(owned) ? owned : [] };
}

// The videos this account has paid for live under their own key. markOwned
// adds to them while a reply may be writing the balance; sharing one stored
// object, either write could put back the other's stale copy.
async function writeAccount(acct) {
  const { owned: _owned, ...rest } = acct;
  await chrome.storage.local.set({ [ACCOUNT_KEY]: rest });
}
const writeOwned = (list) => chrome.storage.local.set({ [OWNED_KEY]: list.slice(0, OWNED_LIST_MAX) });

// The server's session token. Held here rather than anywhere the page can
// reach, and sent as a bearer token on every call.
export async function getSession() {
  const { [SESSION_KEY]: t } = await chrome.storage.local.get(SESSION_KEY);
  return t || null;
}

export async function setSession(token, email) {
  await chrome.storage.local.set({ [SESSION_KEY]: token });
  const prev = await getAccount();
  // The videos the last account paid for are not this one's; the reply that
  // follows a sign-in brings this account's own list.
  await writeOwned([]);
  // A refused token leaves authExpired behind in the stored account; a new
  // session ends that, whether or not the next reply says so.
  await writeAccount({ ...prev, signedIn: true, email: email || null, authExpired: false, renewHint: null });
}

export async function clearSession() {
  await chrome.storage.local.remove(SESSION_KEY);
  const prev = await getAccount();
  // Signing out gives up everything that belongs to the account, the free
  // videos as much as a paid balance, so the next person on this browser
  // never sees the last one's count, renewal date or failed checkout before
  // their own first reply lands.
  await writeOwned([]);
  await writeAccount({
    ...prev, signedIn: false, email: null, linked: false, paid: null, plan: null, status: null,
    free: FREE_CREDITS, resetsOn: null, renewsAt: null, checkout: null, renewHint: null,
  });
}

// A video this account has just been given counts as paid for at once, so
// coming back to it later offers "Open summary" without waiting for the next
// account refresh. The server's list replaces this one whenever it arrives.
// `token` is the session the request went out with: if someone signed out
// or switched accounts while it ran, the video belongs to that other account.
export async function markOwned(videoId, token) {
  if (!videoId || !token || await getSession() !== token) return;
  const prev = await getAccount();
  if (!prev.signedIn) return;
  await writeOwned([videoId, ...prev.owned.filter(v => v !== videoId)]);
}

// The server sends paid: null when it did not look the balance up, which
// means "unchanged", not zero.
export async function rememberAccount(next) { return remember(next); }

async function remember(next) {
  if (!next || typeof next.free !== 'number') return;
  const prev = await getAccount();
  const merged = { ...prev, ...next };
  if (next.paid === null && next.linked) merged.paid = prev.paid;
  if (!next.linked) merged.paid = null;
  if (next.signedIn === undefined) merged.signedIn = prev.signedIn;
  if (next.signedIn && !next.email) merged.email = prev.email;
  merged.updatedAt = Date.now();
  // Only a full account reply lists them; a shorter one leaves the last list
  // in place, and a signed-out one owns nothing.
  if (next.signedIn === false) await writeOwned([]);
  else if (Array.isArray(next.owned)) await writeOwned(next.owned.filter(v => typeof v === 'string'));
  await writeAccount(merged);
}

// priced: the credits shown at the press. The server refuses (PRICE_CHANGED)
// rather than charge more than that; left out, it charges what it measures.
// Of each replay hotspot the server reads only where it starts and ends.
export const analyze = (videoId, { durationSec, priced, hotspots } = {}) =>
  post('analyze', {
    videoId, durationSec: durationSec || undefined, priced: priced || undefined,
    hotspots: (Array.isArray(hotspots) ? hotspots : []).map(h => ({ startSec: h?.startSec, endSec: h?.endSec })),
  });

// Only what the server reads to build an overview, nothing else from the
// library: each video's title, and from its summary the takeaways (it reads
// the first six) and the full summary. The order is kept, because the
// overview names its sources by position. The video ID and channel stay in
// the browser, where the saved overview still lists them.
const COMBINE_TAKEAWAYS = 6;
export const synthesize = (entries) => post('synthesize', {
  entries: (Array.isArray(entries) ? entries : []).map(e => ({
    title: typeof e?.title === 'string' ? e.title : '',
    summary: {
      takeaways: Array.isArray(e?.summary?.takeaways) ? e.summary.takeaways.slice(0, COMBINE_TAKEAWAYS) : [],
      fullSummary: typeof e?.summary?.fullSummary === 'string' ? e.summary.fullSummary : '',
    },
  })),
});
export const checkout = (plan) => post('checkout', { plan });
export const portal = () => post('portal', {});

export async function refreshAccount() {
  // post() mirrors the reply itself, and only while the session it was sent
  // with is still the current one.
  const data = await post('account', {});
  return data.error ? { ...(await getAccount()), error: data.error } : getAccount();
}

// A three-hour video is up to half a minute measuring, two minutes reading its
// parts side by side and one merging them. This is the outer bound, kept under
// the five minutes Chrome lets a service worker wait on one fetch, so a request
// that is genuinely lost ends in a message instead of a spinner that never stops.
const REQUEST_TIMEOUT_MS = 280000;

export async function post(kind, payload, { mirror = true } = {}) {
  const installId = await getInstallId();
  const token = await getSession();

  let res;
  try {
    res = await fetch(`${API_BASE}/v1/${kind}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ installId, ...payload }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    return { error: err && err.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK' };
  }

  const data = await res.json().catch(() => ({}));

  // A sign-in or renewal that finished while this call was out leaves its
  // reply describing a session that is no longer ours. Mirroring it would
  // undo that sign-in: a signed-out summary written over it, or an "expired"
  // that throws away the token it just got.
  if (await getSession() === token) {
    const refused = Boolean(token) && (data.authExpired || data.error === 'AUTH_EXPIRED');
    // Read before the signed-out summary below blanks it.
    const hint = refused ? (await getAccount()).email || null : null;

    // The server is the authority on balances, so mirror it whenever it says.
    if (mirror && data.account) await remember(data.account);
    if (mirror && kind === 'account' && !data.error) await remember(data);

    // The session has expired or was signed with a key we no longer use.
    // Dropping it now means the next call goes out without it rather than
    // repeating this; nothing that is charged works until the person signs
    // in again, which the background first tries silently. renewHint is the
    // address that session belonged to: a silent renewal may only bring back
    // that same person, and a deleted account gets none, so only a sign-in
    // someone chooses can recreate it. The flag is the extension's own; no
    // server reply overwrites it.
    if (refused) {
      await clearSession().catch(() => {});
      const deleted = Boolean(data.accountDeleted || (data.account && data.account.accountDeleted));
      await writeAccount({ ...(await getAccount()), renewHint: deleted ? null : hint }).catch(() => {});
    }
  }

  if (!res.ok) return { ...data, error: data.error || `SERVICE_${res.status}` };
  return data;
}
