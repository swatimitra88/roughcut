// Combined overviews, kept per account (see owner.js) under
// `overviews:<owner>` → { <key>: { key, data, sources, at, seen } }.
// An overview cost a credit and is often the most useful thing someone made,
// so it is kept like a summary rather than shown once. The key is the set of
// videos it covers, sorted, so the same videos ticked in any order find the
// overview already made instead of paying for it again.

import { currentOwner, keyFor } from './owner.js';

const OVERVIEWS = 'overviews';
// Before this list, only the last overview was kept, under this key.
const LEGACY = 'last_synthesis';
// A history of recent work, not an archive: the library holds the summaries.
const MAX_OVERVIEWS = 20;

const ID_RE = /^[A-Za-z0-9_-]{5,24}$/;

export const overviewKey = (ids) => [...new Set(ids)].sort().join(',');

// Only what the overview screen shows, checked, since titles come from pages.
function cleanSource(s) {
  const str = (v) => (typeof v === 'string' ? v.slice(0, 500) : '');
  return ID_RE.test(s?.videoId || '') ? { videoId: s.videoId, title: str(s.title), channel: str(s.channel) } : null;
}

function newestFirst(all) {
  return Object.values(all).sort((a, b) => (b.at || 0) - (a.at || 0));
}

function trim(all) {
  for (const o of newestFirst(all).slice(MAX_OVERVIEWS)) delete all[o.key];
  return all;
}

// The one overview an earlier version kept joins the list the first time it
// is read, so nothing already paid for disappears with the update.
async function readAll(owner) {
  const key = keyFor(OVERVIEWS, owner);
  const legacyKey = keyFor(LEGACY, owner);
  const { [key]: stored = {}, [legacyKey]: old } = await chrome.storage.local.get([key, legacyKey]);
  const all = stored && typeof stored === 'object' ? stored : {};
  if (!old) return all;
  const data = old.synthesis ?? old.data;
  const sources = ([old.sources, old.entries].find(Array.isArray) || []).map(cleanSource).filter(Boolean);
  if (data && typeof data === 'object' && sources.length >= 2) {
    const k = overviewKey(sources.map(s => s.videoId));
    if (!all[k]) all[k] = { key: k, data, sources, at: old.at ?? old.createdAt ?? old.savedAt ?? Date.now(), seen: old.seen !== false };
  }
  await chrome.storage.local.set({ [key]: trim(all) });
  await chrome.storage.local.remove(legacyKey);
  return all;
}

export async function listOverviews(owner) {
  return newestFirst(await readAll(owner || await currentOwner()));
}

export async function findOverview(ids, owner) {
  const all = await readAll(owner || await currentOwner());
  return all[overviewKey(ids)] || null;
}

// `owner` is the account that paid, whoever is signed in by the time the
// answer lands. Left unseen, so a popup that closed mid-run opens it next time.
export async function saveOverview(entries, data, owner) {
  const o = owner || await currentOwner();
  const sources = (Array.isArray(entries) ? entries : []).map(cleanSource).filter(Boolean);
  if (sources.length < 2 || !data || typeof data !== 'object') return null;
  const all = await readAll(o);
  const k = overviewKey(sources.map(s => s.videoId));
  all[k] = { key: k, data, sources, at: Date.now(), seen: false };
  await chrome.storage.local.set({ [keyFor(OVERVIEWS, o)]: trim(all) });
  return all[k];
}

export async function markOverviewSeen(k) {
  const o = await currentOwner();
  const all = await readAll(o);
  if (!all[k] || all[k].seen !== false) return;
  all[k].seen = true;
  await chrome.storage.local.set({ [keyFor(OVERVIEWS, o)]: all });
}

export async function deleteOverview(k) {
  const o = await currentOwner();
  const all = await readAll(o);
  if (!all[k]) return;
  delete all[k];
  await chrome.storage.local.set({ [keyFor(OVERVIEWS, o)]: all });
}
