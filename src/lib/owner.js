// Whose saved videos are on screen. Each Google account keeps its own library,
// saved-for-later list, collections, combined overviews and export folder
// on this browser, so the next person on a shared computer never sees what the
// last one summarized. Signing out shows a separate "guest" set, which starts
// empty; signing back in brings the account's own set straight back.

export const GUEST = 'guest';

// Everything an account owns, stored under `<base>:<owner>`. 'last_synthesis'
// is the single overview kept before overviews.js kept a list; it is still
// moved here, and the list takes it in when next read.
const OWNED_BASES = ['library', 'queue', 'collections', 'last_synthesis', 'overviews'];

export const keyFor = (base, owner) => `${base}:${owner}`;

// Which account took the library saved before accounts had their own.
export const LEGACY_OWNER_KEY = 'legacy_owner';

// The session token is `<body>.<signature>`, and the body is base64url JSON
// carrying the Google account id. Read here only to tell accounts apart; the
// server is what checks the signature.
function uidFromToken(token) {
  try {
    const body = String(token).split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(body + '='.repeat((4 - (body.length % 4)) % 4)));
    return json && json.uid ? String(json.uid) : null;
  } catch {
    return null;
  }
}

async function readOwner() {
  const { session, account } = await chrome.storage.local.get(['session', 'account']);
  if (!session || !account || !account.signedIn) return GUEST;
  const uid = uidFromToken(session);
  if (uid) return `u:${uid}`;
  return account.email ? `e:${String(account.email).toLowerCase()}` : GUEST;
}

// Videos saved before accounts had their own sets, or saved while signed out,
// go to the next account that signs in on this browser: moved, never copied,
// so they end up with exactly one person. An entry the account already has
// keeps the account's own copy.
async function adoptUnowned(owner) {
  const sources = [...OWNED_BASES, ...OWNED_BASES.map(b => keyFor(b, GUEST))];
  const found = await chrome.storage.local.get(sources);
  if (!Object.keys(found).length) return;
  const mine = await chrome.storage.local.get(OWNED_BASES.map(b => keyFor(b, owner)));
  const out = {};
  for (const base of OWNED_BASES) {
    const legacy = found[base], guest = found[keyFor(base, GUEST)], own = mine[keyFor(base, owner)];
    if (legacy === undefined && guest === undefined) continue;
    if (base === 'last_synthesis') {
      const newest = [own, guest, legacy].filter(Boolean).sort((a, b) => (b.at || 0) - (a.at || 0))[0];
      if (newest) out[keyFor(base, owner)] = newest;
    } else {
      out[keyFor(base, owner)] = { ...(legacy || {}), ...(guest || {}), ...(own || {}) };
    }
  }
  // The export folder chosen before this update goes with the old library
  // (see vault.js getFolder), recorded here because only the popup can move it.
  if (OWNED_BASES.some(b => found[b] !== undefined)) out[LEGACY_OWNER_KEY] = owner;
  await chrome.storage.local.set(out);
  await chrome.storage.local.remove(Object.keys(found));
}

// The owner every read and write of saved videos goes through. A signed-in
// account first takes over anything left unowned on this browser.
export async function currentOwner() {
  const owner = await readOwner();
  if (owner !== GUEST) await adoptUnowned(owner).catch(() => {});
  return owner;
}

export async function ownedKey(base, owner) {
  return keyFor(base, owner || await currentOwner());
}
