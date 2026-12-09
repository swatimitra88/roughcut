import { currentOwner, keyFor } from './owner.js';

// Each account's queue, collections and library are stored under their own
// keys (see owner.js). Functions that touch several resolve the owner once.
const keys = async (owner) => {
  const o = owner || await currentOwner();
  return { queue: keyFor('queue', o), collections: keyFor('collections', o), library: keyFor('library', o) };
};
const MAX_QUEUE = 300;

// ── Queue: videos saved for later, with no AI call spent yet ─────────────────

export async function addToQueue(entry) {
  const k = await keys();
  const { [k.queue]: queue = {} } = await chrome.storage.local.get(k.queue);
  const sec = Number(entry.durationSec);

  queue[entry.videoId] = {
    videoId: entry.videoId,
    title: entry.title,
    channel: entry.channel,
    thumbnail: entry.thumbnail,
    url: entry.url,
    collectionId: entry.collectionId || null,
    // The panel knows the length when the video is saved; the popup has no
    // player, and needs it to show a batch's price before anything is spent.
    durationSec: Number.isFinite(sec) && sec > 0 ? Math.round(sec) : null,
    addedAt: Date.now(),
  };

  const ids = Object.keys(queue);
  if (ids.length > MAX_QUEUE) {
    const oldest = ids.sort((a, b) => queue[a].addedAt - queue[b].addedAt)[0];
    delete queue[oldest];
  }

  await chrome.storage.local.set({ [k.queue]: queue });
}

export async function listQueue(collectionId) {
  const k = await keys();
  const { [k.queue]: queue = {} } = await chrome.storage.local.get(k.queue);
  return Object.values(queue)
    .filter(e => collectionId === undefined || e.collectionId === collectionId)
    .sort((a, b) => b.addedAt - a.addedAt);
}

// `owner` as in removeFromQueue: a batch checks the list of the account that
// started it, whoever is signed in now.
export async function isQueued(videoId, owner) {
  const k = await keys(owner);
  const { [k.queue]: queue = {} } = await chrome.storage.local.get(k.queue);
  return Boolean(queue[videoId]);
}

// `owner` is the account a finished run belongs to, when known (see
// updateLibraryEntry).
export async function removeFromQueue(videoId, owner) {
  const k = await keys(owner);
  const { [k.queue]: queue = {} } = await chrome.storage.local.get(k.queue);
  delete queue[videoId];
  await chrome.storage.local.set({ [k.queue]: queue });
}

// ── Collections: named groups spanning queued and summarized videos ──────────

export async function createCollection(name) {
  const k = await keys();
  const { [k.collections]: collections = {} } = await chrome.storage.local.get(k.collections);
  const id = `c_${Date.now().toString(36)}`;
  collections[id] = { id, name, createdAt: Date.now() };
  await chrome.storage.local.set({ [k.collections]: collections });
  return collections[id];
}

export async function listCollections() {
  const k = await keys();
  const { [k.collections]: collections = {} } = await chrome.storage.local.get(k.collections);
  return Object.values(collections).sort((a, b) => b.createdAt - a.createdAt);
}

export async function renameCollection(id, name) {
  const k = await keys();
  const { [k.collections]: collections = {} } = await chrome.storage.local.get(k.collections);
  if (collections[id]) {
    collections[id].name = name;
    await chrome.storage.local.set({ [k.collections]: collections });
  }
}

// Removes the collection and detaches its members, which are kept.
export async function deleteCollection(id) {
  const k = await keys();
  const { [k.collections]: collections = {}, [k.queue]: queue = {}, [k.library]: library = {} } =
    await chrome.storage.local.get([k.collections, k.queue, k.library]);

  delete collections[id];
  for (const e of Object.values(queue)) if (e.collectionId === id) e.collectionId = null;
  for (const e of Object.values(library)) if (e.collectionId === id) e.collectionId = null;

  await chrome.storage.local.set({ [k.collections]: collections, [k.queue]: queue, [k.library]: library });
}

// A video may live in the queue, the library, or both — tag it wherever it is.
export async function assignToCollection(videoId, collectionId) {
  const k = await keys();
  const { [k.queue]: queue = {}, [k.library]: library = {} } = await chrome.storage.local.get([k.queue, k.library]);
  if (queue[videoId]) queue[videoId].collectionId = collectionId;
  if (library[videoId]) library[videoId].collectionId = collectionId;
  await chrome.storage.local.set({ [k.queue]: queue, [k.library]: library });
}

export async function getCollectionContents(collectionId) {
  const k = await keys();
  const { [k.queue]: queue = {}, [k.library]: library = {} } = await chrome.storage.local.get([k.queue, k.library]);
  const match = e => e.collectionId === collectionId;
  return {
    queued: Object.values(queue).filter(match).sort((a, b) => b.addedAt - a.addedAt),
    summarized: Object.values(library).filter(match).sort((a, b) => b.savedAt - a.savedAt),
  };
}

export async function getCollectionCounts() {
  const k = await keys();
  const { [k.queue]: queue = {}, [k.library]: library = {} } = await chrome.storage.local.get([k.queue, k.library]);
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
