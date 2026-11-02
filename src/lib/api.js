const API_BASE = 'https://roughcut-api.roughcut-aria.workers.dev';

const INSTALL_ID_KEY = 'install_id';
const ACCOUNT_KEY = 'account';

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
  return a || { free: FREE_CREDITS, freeLimit: FREE_CREDITS, linked: false, paid: null };
}

// The server sends paid: null when it did not look the balance up, which
// means "unchanged", not zero.
async function remember(next) {
  if (!next || typeof next.free !== 'number') return;
  const prev = await getAccount();
  const merged = { ...prev, ...next };
  if (next.paid === null && next.linked) merged.paid = prev.paid;
  if (!next.linked) merged.paid = null;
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

export async function activateLicense(key) {
  const data = await post('license', { key });
  if (!data.error) await remember(data);
  return data;
}

async function post(kind, payload) {
  const installId = await getInstallId();

  let res;
  try {
    res = await fetch(`${API_BASE}/v1/${kind}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installId, ...payload }),
    });
  } catch {
    return { error: 'NETWORK' };
  }

  const data = await res.json().catch(() => ({}));

  // The server is the authority on balances, so mirror it whenever it says.
  if (data.account) await remember(data.account);

  if (!res.ok) return { ...data, error: data.error || `SERVICE_${res.status}` };
  return data;
}
