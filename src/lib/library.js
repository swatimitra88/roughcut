const LIBRARY_KEY = 'library';
const MAX_ENTRIES = 200;

export async function saveToLibrary(entry) {
  const { [LIBRARY_KEY]: library = {} } = await chrome.storage.local.get(LIBRARY_KEY);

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

  const ids = Object.keys(library);
  if (ids.length > MAX_ENTRIES) {
    const oldest = ids.sort((a, b) => library[a].savedAt - library[b].savedAt)[0];
    delete library[oldest];
  }

  await chrome.storage.local.set({ [LIBRARY_KEY]: library });
}

export async function listLibrary() {
  const { [LIBRARY_KEY]: library = {} } = await chrome.storage.local.get(LIBRARY_KEY);
  return Object.values(library).sort((a, b) => b.savedAt - a.savedAt);
}

export async function getFromLibrary(videoId) {
  const { [LIBRARY_KEY]: library = {} } = await chrome.storage.local.get(LIBRARY_KEY);
  return library[videoId] || null;
}

export async function deleteFromLibrary(videoId) {
  const { [LIBRARY_KEY]: library = {} } = await chrome.storage.local.get(LIBRARY_KEY);
  delete library[videoId];
  await chrome.storage.local.set({ [LIBRARY_KEY]: library });
}

export async function clearLibrary() {
  await chrome.storage.local.set({ [LIBRARY_KEY]: {} });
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
// entry when absent rather than assuming one already exists.
export async function updateLibraryEntry(meta, patch) {
  const { [LIBRARY_KEY]: library = {} } = await chrome.storage.local.get(LIBRARY_KEY);
  const existing = library[meta.videoId] || {
    videoId: meta.videoId,
    title: meta.title,
    channel: meta.channel,
    thumbnail: meta.thumbnail,
    url: meta.url,
    collectionId: null,
  };

  library[meta.videoId] = { ...existing, ...patch, savedAt: Date.now() };
  await chrome.storage.local.set({ [LIBRARY_KEY]: library });
}
