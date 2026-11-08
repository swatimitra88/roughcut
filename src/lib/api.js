const API_BASE = 'https://roughcut-api.roughcut-aria.workers.dev';

const INSTALL_ID_KEY = 'install_id';
const ACCOUNT_KEY = 'account';
const SESSION_KEY = 'session';

export const FREE_CREDITS = 3;
export const LONG_VIDEO_SECONDS = 900;

// Mirrors the server's rule so the cost can be shown before anyone clicks.
// The server re-measures the video afterwards and has the final say.
export const creditsFor = (sec) => (Number.isFinite(sec) && sec > LONG_VIDEO_SECONDS ? 2 : 1);

export const PLANS = [
  { id: 'starter',  name: 'Starter',     price: '$5',  per: '/mo',  credits: 20 },
  { id: 'standard', name: 'Standard',    price: '$10', per: '/mo',  credits: 50, best: true },
  { id: 'pro',      name: 'Pro',         price: '$20', per: '/mo',  credits: 120 },
  { id: 'pack',     name: 'Video pack',  price: '$6',  per: 'once', credits: 20 },
];

export async function getInstallId() {
  const { [INSTALL_ID_KEY]: existing } = await chrome.storage.local.get(INSTALL_ID_KEY);
  if (existing) return existing;
  const id = crypto.randomUUID().replace(/-/g, '');
  await chrome.storage.local.set({ [INSTALL_ID_KEY]: id });
  return id;
}

export async function getAccount() {
  const { [ACCOUNT_KEY]: a } = await chrome.storage.local.get(ACCOUNT_KEY);
  // signedIn has to be seeded: without it the first paint of an already
  // signed-in person reads "Sign in to buy".
  return a || { free: FREE_CREDITS, freeLimit: FREE_CREDITS, signedIn: false, email: null, linked: false, paid: null };
}

// The server's session token. Held here rather than anywhere the page can
// reach, and sent as a bearer token on every call.
export async function getSession() {
  const { [SESSION_KEY]: t } = await chrome.storage.local.get(SESSION_KEY);
  return t || null;
}

export async function setSession(token, email) {
  await chrome.storage.local.set({ [SESSION_KEY]: token });
  const prev = await getAccount();
  await chrome.storage.local.set({ [ACCOUNT_KEY]: { ...prev, signedIn: true, email: email || null } });
}

export async function clearSession() {
  await chrome.storage.local.remove(SESSION_KEY);
  const prev = await getAccount();
  // Signing out gives up the paid balance with the account it belongs to; the
  // free allowance is this browser's and stays.
  await chrome.storage.local.set({
    [ACCOUNT_KEY]: { ...prev, signedIn: false, email: null, linked: false, paid: null, plan: null, status: null },
  });
}

// The server sends paid: null when it did not look the balance up, which
// means "unchanged", not zero.
async function remember(next) {
  if (!next || typeof next.free !== 'number') return;
  const prev = await getAccount();
  const merged = { ...prev, ...next };
  if (next.paid === null && next.linked) merged.paid = prev.paid;
  if (!next.linked) merged.paid = null;
  if (next.signedIn === undefined) merged.signedIn = prev.signedIn;
  if (next.signedIn && !next.email) merged.email = prev.email;
  merged.updatedAt = Date.now();
  await chrome.storage.local.set({ [ACCOUNT_KEY]: merged });
}

export const analyze = (videoId, { durationSec, hotspots } = {}) =>
  post('analyze', { videoId, durationSec: durationSec || undefined, hotspots: hotspots || [] });
export const synthesize = (entries) => post('synthesize', { entries });
export const checkout = (plan) => post('checkout', { plan });
export const portal = () => post('portal', {});

export async function refreshAccount() {
  const data = await post('account', {});
  if (!data.error) await remember(data);
  return data.error ? { ...(await getAccount()), error: data.error } : getAccount();
}

// The server gives Gemini two minutes; this is the outer bound, so a request
// that is genuinely lost ends in a message instead of a spinner that never stops.
const REQUEST_TIMEOUT_MS = 150000;

export async function post(kind, payload) {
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

  // The server is the authority on balances, so mirror it whenever it says.
  if (data.account) await remember(data.account);

  // The session has expired or was signed with a key we no longer use. Dropping
  // it now means the next call is a clean anonymous one rather than a repeat of
  // this, and the free tier keeps working either way.
  if (data.authExpired || data.error === 'AUTH_EXPIRED') await clearSession().catch(() => {});

  if (!res.ok) return { ...data, error: data.error || `SERVICE_${res.status}` };
  return data;
}
