import { summarize as apiSummarize, chapters as apiChapters, clips as apiClips, synthesize as apiSynthesize, getRemaining } from './lib/api.js';
import { getCachedSummary, setCachedSummary, getProStatus } from './lib/storage.js';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg).then(sendResponse).catch(err => sendResponse({ error: err.message }));
  return true;
});

async function handleMessage(msg) {
  switch (msg.type) {
    case 'SUMMARIZE_WITH_URL':  return summarize(msg.videoId, msg.force);
    case 'GET_CHAPTERS':        return apiChapters(msg.videoId);
    case 'GET_CLIPS':           return apiClips(msg.videoId, msg.hotspots);
    case 'SYNTHESIZE':          return apiSynthesize(msg.entries);
    case 'GET_USAGE':           return getUsageStatus();
    case 'CHECK_PRO_STATUS':    return getProStatus();
    case 'OPEN_UPGRADE_PAGE':   return openUpgradePage();
    case 'OPEN_OPTIONS':        return openOptionsPage();
    default:                    throw new Error('UNKNOWN_MESSAGE_TYPE');
  }
}

async function summarize(videoId, force = false) {
  if (!force) {
    const cached = await getCachedSummary(videoId);
    if (cached) return { summary: cached.summary, fromCache: true };
  }

  const result = await apiSummarize(videoId);
  if (result.error) return result;

  await setCachedSummary(videoId, result.summary);
  return result;
}

async function getUsageStatus() {
  const [remaining, pro] = await Promise.all([getRemaining(), getProStatus()]);
  return { remaining, isPro: pro.isPro };
}

async function openUpgradePage() {
  await chrome.tabs.create({ url: 'https://extensionpay.com/extension/roughcut' });
  return { ok: true };
}

async function openOptionsPage() {
  await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') });
  return { ok: true };
}
