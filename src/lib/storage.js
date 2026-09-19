const KEYS = {
  CACHE: 'summary_cache',
  SETTINGS: 'settings',
  PRO: 'pro_status',
};

export async function getCachedSummary(videoId) {
  const { [KEYS.CACHE]: cache = {} } = await chrome.storage.local.get(KEYS.CACHE);
  return cache[videoId] || null;
}

export async function setCachedSummary(videoId, summary) {
  const { [KEYS.CACHE]: cache = {} } = await chrome.storage.local.get(KEYS.CACHE);
  cache[videoId] = { summary, cachedAt: Date.now() };

  const entries = Object.entries(cache);
  if (entries.length > 100) {
    const oldest = entries.sort((a, b) => a[1].cachedAt - b[1].cachedAt)[0][0];
    delete cache[oldest];
  }
  await chrome.storage.local.set({ [KEYS.CACHE]: cache });
}

export async function getSettings() {
  const { [KEYS.SETTINGS]: s } = await chrome.storage.local.get(KEYS.SETTINGS);
  return s || { theme: 'auto' };
}

export async function getProStatus() {
  const { [KEYS.PRO]: p } = await chrome.storage.local.get(KEYS.PRO);
  return p || { isPro: false };
}

export async function setProStatus(isPro) {
  await chrome.storage.local.set({ [KEYS.PRO]: { isPro, updatedAt: Date.now() } });
}
