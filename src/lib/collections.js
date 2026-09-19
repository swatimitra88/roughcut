const QUEUE_KEY = 'queue';
const COLLECTIONS_KEY = 'collections';
const MAX_QUEUE = 300;

// ── Queue: videos saved for later, with no AI call spent yet ─────────────────

export async function addToQueue(entry) {
  const { [QUEUE_KEY]: queue = {} } = await chrome.storage.local.get(QUEUE_KEY);

  queue[entry.videoId] = {
    videoId: entry.videoId,
    title: entry.title,
    channel: entry.channel,
    thumbnail: entry.thumbnail,
    url: entry.url,
    collectionId: entry.collectionId || null,
    addedAt: Date.now(),
  };

  const ids = Object.keys(queue);
  if (ids.length > MAX_QUEUE) {
    const oldest = ids.sort((a, b) => queue[a].addedAt - queue[b].addedAt)[0];
    delete queue[oldest];
  }

  await chrome.storage.local.set({ [QUEUE_KEY]: queue });
}

export async function listQueue(collectionId) {
  const { [QUEUE_KEY]: queue = {} } = await chrome.storage.local.get(QUEUE_KEY);
  return Object.values(queue)
    .filter(e => collectionId === undefined || e.collectionId === collectionId)
    .sort((a, b) => b.addedAt - a.addedAt);
}

export async function isQueued(videoId) {
  const { [QUEUE_KEY]: queue = {} } = await chrome.storage.local.get(QUEUE_KEY);
  return Boolean(queue[videoId]);
}

export async function removeFromQueue(videoId) {
  const { [QUEUE_KEY]: queue = {} } = await chrome.storage.local.get(QUEUE_KEY);
  delete queue[videoId];
  await chrome.storage.local.set({ [QUEUE_KEY]: queue });
}

// ── Collections: named groups spanning queued and summarized videos ──────────

export async function createCollection(name) {
  const { [COLLECTIONS_KEY]: collections = {} } = await chrome.storage.local.get(COLLECTIONS_KEY);
  const id = `c_${Date.now().toString(36)}`;
  collections[id] = { id, name, createdAt: Date.now() };
  await chrome.storage.local.set({ [COLLECTIONS_KEY]: collections });
  return collections[id];
}

export async function listCollections() {
  const { [COLLECTIONS_KEY]: collections = {} } = await chrome.storage.local.get(COLLECTIONS_KEY);
  return Object.values(collections).sort((a, b) => b.createdAt - a.createdAt);
}

export async function renameCollection(id, name) {
  const { [COLLECTIONS_KEY]: collections = {} } = await chrome.storage.local.get(COLLECTIONS_KEY);
  if (collections[id]) {
    collections[id].name = name;
    await chrome.storage.local.set({ [COLLECTIONS_KEY]: collections });
  }
}

// Removes the collection and detaches its members, which are kept.
export async function deleteCollection(id) {
  const { collections = {}, queue = {}, library = {} } =
    await chrome.storage.local.get([COLLECTIONS_KEY, QUEUE_KEY, 'library']);

  delete collections[id];
  for (const e of Object.values(queue)) if (e.collectionId === id) e.collectionId = null;
  for (const e of Object.values(library)) if (e.collectionId === id) e.collectionId = null;

  await chrome.storage.local.set({ [COLLECTIONS_KEY]: collections, [QUEUE_KEY]: queue, library });
}

// A video may live in the queue, the library, or both — tag it wherever it is.
export async function assignToCollection(videoId, collectionId) {
  const { queue = {}, library = {} } = await chrome.storage.local.get([QUEUE_KEY, 'library']);
  if (queue[videoId]) queue[videoId].collectionId = collectionId;
  if (library[videoId]) library[videoId].collectionId = collectionId;
  await chrome.storage.local.set({ [QUEUE_KEY]: queue, library });
}

export async function getCollectionContents(collectionId) {
  const { queue = {}, library = {} } = await chrome.storage.local.get([QUEUE_KEY, 'library']);
  const match = e => e.collectionId === collectionId;
  return {
    queued: Object.values(queue).filter(match).sort((a, b) => b.addedAt - a.addedAt),
    summarized: Object.values(library).filter(match).sort((a, b) => b.savedAt - a.savedAt),
  };
}

export async function getCollectionCounts() {
  const { queue = {}, library = {} } = await chrome.storage.local.get([QUEUE_KEY, 'library']);
  const counts = {};
  const bump = (id, key) => {
    if (!id) return;
    counts[id] = counts[id] || { queued: 0, summarized: 0 };
    counts[id][key] += 1;
  };
  for (const e of Object.values(queue)) bump(e.collectionId, 'queued');
  for (const e of Object.values(library)) bump(e.collectionId, 'summarized');
  return counts;
}
