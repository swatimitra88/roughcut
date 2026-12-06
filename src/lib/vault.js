/* Writes the library out as Markdown files into a folder the user picks.
   The directory handle is kept in IndexedDB rather than chrome.storage because
   FileSystemDirectoryHandle is a structured-cloneable object that chrome.storage
   cannot serialise. */

import { currentOwner, GUEST, LEGACY_OWNER_KEY } from './owner.js';

const DB_NAME = 'roughcut-vault';
const STORE = 'handles';
// The folder belongs to the account that chose it (see owner.js), so a second
// account on this browser never writes its summaries into the first one's folder.
const LEGACY_HANDLE_KEY = 'dir';
const handleKey = (owner) => `dir:${owner}`;

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function put(key, value) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function get(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export function isSupported() {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

export async function chooseFolder() {
  const handle = await window.showDirectoryPicker({ id: 'roughcut', mode: 'readwrite' });
  await put(handleKey(await currentOwner()), handle);
  return handle;
}

// A folder chosen before folders belonged to accounts goes, once, to the
// account that took the library it exported (see owner.js). Any other account
// on this browser chooses its own.
export async function getFolder() {
  const owner = await currentOwner();
  const own = await get(handleKey(owner));
  if (own || owner === GUEST) return own;
  const { [LEGACY_OWNER_KEY]: heir } = await chrome.storage.local.get(LEGACY_OWNER_KEY);
  if (heir && heir !== owner) return null;
  const legacy = await get(LEGACY_HANDLE_KEY);
  if (!legacy) return null;
  await put(handleKey(owner), legacy);
  await put(LEGACY_HANDLE_KEY, null);
  return legacy;
}

export async function forgetFolder() {
  await put(handleKey(await currentOwner()), null);
}

// Chrome drops write permission across restarts, so it has to be re-checked
// rather than assumed from the stored handle.
export async function folderReady(handle, { prompt = false } = {}) {
  if (!handle) return false;
  const opts = { mode: 'readwrite' };
  if (await handle.queryPermission(opts) === 'granted') return true;
  if (!prompt) return false;
  return await handle.requestPermission(opts) === 'granted';
}

export function fileNameFor(entry) {
  // Letters and digits in any script, as content.js does: stripping to
  // [a-z0-9] named every Hindi or Japanese video "untitled".
  const slug = (entry.title || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 70) || 'untitled';
  return `${slug}-${entry.videoId}.md`;
}

// Appends the start time without assuming the URL already has a query string:
// a youtu.be link has none, and "&t=" would become part of its path.
export function urlAt(url, sec) {
  try {
    const u = new URL(url);
    u.searchParams.set('t', `${Math.max(0, Math.round(sec))}s`);
    return u.href;
  } catch {
    return url;
  }
}

export function toMarkdown(entry) {
  const fmt = (sec) => {
    const v = Math.max(0, Math.round(sec));
    const h = Math.floor(v / 3600), m = Math.floor((v % 3600) / 60), r = v % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
             : `${m}:${String(r).padStart(2, '0')}`;
  };
  const url = entry.url || `https://www.youtube.com/watch?v=${entry.videoId}`;
  const L = [];

  // Front matter so note apps can index these without parsing the body.
  L.push('---');
  L.push(`title: "${(entry.title || '').replace(/"/g, '\\"')}"`);
  if (entry.channel) L.push(`channel: "${entry.channel.replace(/"/g, '\\"')}"`);
  L.push(`url: ${url}`);
  L.push(`saved: ${new Date(entry.savedAt || Date.now()).toISOString()}`);
  L.push('---', '');

  L.push(`# ${entry.title || 'Untitled video'}`, '');
  if (entry.channel) L.push(`**${entry.channel}** · [Watch](${url})`, '');
  else L.push(`[Watch](${url})`, '');

  const takeaways = entry.summary?.takeaways;
  if (Array.isArray(takeaways) && takeaways.length) {
    L.push('## Key takeaways', '');
    takeaways.forEach(t => L.push(`- ${t}`));
    L.push('');
  }

  if (entry.summary?.fullSummary) {
    L.push('## Summary', '', entry.summary.fullSummary, '');
  }

  if (entry.chapters?.length) {
    L.push('## Chapters', '');
    entry.chapters.forEach(c => {
      L.push(`- **[${fmt(c.startSec)}](${urlAt(url, c.startSec)})** — ${c.title}`);
      if (c.detail) L.push(`  ${c.detail}`);
    });
    L.push('');
  }

  if (entry.clips?.length) {
    L.push('## Clips', '');
    entry.clips.forEach(c => {
      const flag = c.replayBacked ? ' · most replayed' : '';
      L.push(`### ${c.hook}`);
      L.push(`[${fmt(c.startSec)}–${fmt(c.endSec)}](${urlAt(url, c.startSec)}) · score ${Math.round(c.score)}${flag}`, '');
      if (c.why) L.push(c.why, '');
      if (c.caption) L.push(`> ${c.caption}`, '');
    });
  }

  return L.join('\n');
}

export async function writeEntry(handle, entry) {
  const file = await handle.getFileHandle(fileNameFor(entry), { create: true });
  const w = await file.createWritable();
  await w.write(toMarkdown(entry));
  await w.close();
}

// Returns { written, failed } rather than throwing, so one bad entry cannot
// abort a whole export.
export async function syncAll(handle, entries) {
  let written = 0, failed = 0;
  for (const entry of entries) {
    if (!entry.summary && !entry.chapters?.length && !entry.clips?.length) continue;
    try { await writeEntry(handle, entry); written++; }
    catch { failed++; }
  }
  return { written, failed };
}

const NUDGE_KEY = 'vault_nudge_dismissed';
// Asked once the first summary is in: the moment someone has just seen what
// is worth keeping.
const NUDGE_AFTER = 1;

// chrome.storage.local caps at ~10MB without unlimitedStorage. With it the cap
// is gone, but usage is still worth surfacing — a bloated profile is slow.
const SOFT_LIMIT_BYTES = 8 * 1024 * 1024;

export async function storageUsed() {
  try {
    const bytes = await chrome.storage.local.getBytesInUse(null);
    return { bytes, pressure: bytes / SOFT_LIMIT_BYTES };
  } catch {
    return { bytes: 0, pressure: 0 };
  }
}

export function formatBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

// The offer only earns its place once the user has enough saved to lose.
export async function shouldNudge(entryCount, hasFolder) {
  if (hasFolder || entryCount < NUDGE_AFTER) return false;
  const { [NUDGE_KEY]: dismissed } = await chrome.storage.local.get(NUDGE_KEY);
  return !dismissed;
}

export async function dismissNudge() {
  await chrome.storage.local.set({ [NUDGE_KEY]: true });
}
