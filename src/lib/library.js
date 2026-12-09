import { ownedKey } from './owner.js';

// Each account's library is stored under its own key (see owner.js).
const LIBRARY = 'library';
const MAX_ENTRIES = 500;

// Every summary cost a credit, so only the oldest loose ones age out: a video
// the user filed into a collection was kept on purpose, and the one just
// written was paid for this minute. If nothing else is evictable the library
// runs over the cap rather than lose either.
function prune(library, keepId) {
  const excess = Object.keys(library).length - MAX_ENTRIES;
  if (excess <= 0) return;
  Object.keys(library)
    .filter(id => id !== keepId && !library[id].collectionId)
    .sort((a, b) => (library[a].savedAt || 0) - (library[b].savedAt || 0))
    .slice(0, excess)
    .forEach(id => { delete library[id]; });
}

export async function saveToLibrary(entry) {
  const key = await ownedKey(LIBRARY);
  const { [key]: library = {} } = await chrome.storage.local.get(key);

  library[entry.videoId] = {
    videoId: entry.videoId,
    title: entry.title,
    channel: entry.channel,
    thumbnail: entry.thumbnail,
    url: entry.url,
    summary: entry.summary,
    model: entry.model,
    savedAt: Date.now(),
  };

  prune(library, entry.videoId);
  await chrome.storage.local.set({ [key]: library });
}

export async function listLibrary() {
  const key = await ownedKey(LIBRARY);
  const { [key]: library = {} } = await chrome.storage.local.get(key);
  return Object.values(library).sort((a, b) => b.savedAt - a.savedAt);
}

export async function getFromLibrary(videoId) {
  const key = await ownedKey(LIBRARY);
  const { [key]: library = {} } = await chrome.storage.local.get(key);
  return library[videoId] || null;
}

export async function deleteFromLibrary(videoId) {
  const key = await ownedKey(LIBRARY);
  const { [key]: library = {} } = await chrome.storage.local.get(key);
  delete library[videoId];
  await chrome.storage.local.set({ [key]: library });
}

export async function clearLibrary() {
  await chrome.storage.local.set({ [await ownedKey(LIBRARY)]: {} });
}

export function relativeTime(ts) {
  const diff = Date.now() - ts;
  const min = 60_000, hr = 3_600_000, day = 86_400_000;
  if (diff < min) return 'just now';
  if (diff < hr) return `${Math.floor(diff / min)}m ago`;
  if (diff < day) return `${Math.floor(diff / hr)}h ago`;
  if (diff < day * 7) return `${Math.floor(diff / day)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// Chapters and clips can be generated without a summary, so this creates the
// entry when absent rather than assuming one already exists. `owner` is the
// account that asked for the result, when that is known: someone may have
// signed out or switched accounts while it ran, and it is theirs either way.
export async function updateLibraryEntry(meta, patch, owner) {
  const key = await ownedKey(LIBRARY, owner);
  const queueKey = await ownedKey('queue', owner);
  const { [key]: library = {}, [queueKey]: queue = {} } = await chrome.storage.local.get([key, queueKey]);
  const existing = library[meta.videoId] || {
    videoId: meta.videoId,
    title: meta.title,
    channel: meta.channel,
    thumbnail: meta.thumbnail,
    url: meta.url,
    // A queued video keeps the collection it was filed in. The watch-page panel
    // knows nothing of collections, so the queue entry is the source there.
    collectionId: meta.collectionId || queue[meta.videoId]?.collectionId || null,
  };

  library[meta.videoId] = { ...existing, ...patch, savedAt: Date.now() };
  prune(library, meta.videoId);
  // A summarized video is no longer waiting, wherever it was summarized. Left
  // on the saved list, it came back as "not summarized" once its summary was
  // deleted. One write for both, so neither list is seen without the other.
  const out = { [key]: library };
  if (queue[meta.videoId]) {
    delete queue[meta.videoId];
    out[queueKey] = queue;
  }
  await chrome.storage.local.set(out);
}
