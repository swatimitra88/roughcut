const API_BASE = 'https://roughcut-api.roughcut-aria.workers.dev';

const INSTALL_ID_KEY = 'install_id';
const REMAINING_KEY = 'remaining';

export const FREE_PER_MONTH = 5;

export async function getInstallId() {
  const { [INSTALL_ID_KEY]: existing } = await chrome.storage.local.get(INSTALL_ID_KEY);
  if (existing) return existing;
  const id = crypto.randomUUID().replace(/-/g, '');
  await chrome.storage.local.set({ [INSTALL_ID_KEY]: id });
  return id;
}

export async function getRemaining() {
  const { [REMAINING_KEY]: r } = await chrome.storage.local.get(REMAINING_KEY);
  return typeof r === 'number' ? r : FREE_PER_MONTH;
}

export const summarize = (videoId) => call('summarize', videoId);
export const chapters  = (videoId) => call('chapters', videoId);
export const clips     = (videoId, hotspots) => call('clips', videoId, { hotspots });

export async function synthesize(entries) {
  return post('synthesize', { entries });
}

async function call(kind, videoId, extra) {
  return post(kind, { videoId, ...extra });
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

  // The server is the authority on what is left, so mirror it whenever it says.
  if (typeof data.remaining === 'number') {
    await chrome.storage.local.set({ [REMAINING_KEY]: data.remaining });
  }

  if (!res.ok) return { error: data.error || `SERVICE_${res.status}`, remaining: data.remaining };
  return data;
}
