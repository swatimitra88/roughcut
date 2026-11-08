/* Roughcut — toolbar popup.
   Every value originating from a YouTube page (title, channel, thumbnail, watch
   URL, summary text) is untrusted: it is written with textContent only, never
   innerHTML, and every URL is re-validated against an allowlist before use. */

import { listLibrary, deleteFromLibrary, relativeTime, updateLibraryEntry } from './lib/library.js';
import {
  listQueue, isQueued, removeFromQueue,
  listCollections, createCollection, assignToCollection, deleteCollection,
} from './lib/collections.js';
import { PLANS, FREE_CREDITS } from './lib/api.js';
import * as vault from './lib/vault.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TRASH = ['M3 4.5h10', 'M6.4 4.5V3.2h3.2v1.3', 'M4.5 4.5l.55 7.9a1 1 0 0 0 1 .93h3.9a1 1 0 0 0 1-.93l.55-7.9'];
const $ = (id) => document.getElementById(id);

let entries = [];
let queued = [];
let running = [];
let collections = [];
let activeState = 'all';
let activeCollection = null;
let currentEntry = null;
let synthesis = null;
let account = null;
let confirmTimer = null;
let batchRunning = false;
let batchNote = '';
let combineRunning = false;
const selected = new Set();

// The server refuses more than this in one synthesis.
const MAX_COMBINE = 12;

// ── DOM helpers ──────────────────────────────────────────────────────────────
function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = String(text);
  return n;
}

function icon(paths, size) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 16 16', width: size, height: size, fill: 'none',
    stroke: 'currentColor', 'stroke-width': '1.4',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) svg.setAttribute(k, String(v));
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

// ── Untrusted-value hardening ────────────────────────────────────────────────
const ID_RE = /^[A-Za-z0-9_-]{5,24}$/;

function safeWatchUrl(e) {
  const id = ID_RE.test(e.videoId || '') ? e.videoId : '';
  const fallback = id ? `https://www.youtube.com/watch?v=${id}` : null;
  try {
    const u = new URL(e.url);
    const h = u.hostname.toLowerCase();
    const ok = u.protocol === 'https:' && (h === 'youtu.be' || h === 'youtube.com' || h.endsWith('.youtube.com'));
    return ok ? u.href : fallback;
  } catch { return fallback; }
}

function safeThumb(e) {
  const id = ID_RE.test(e.videoId || '') ? e.videoId : '';
  const fallback = id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : '';
  try {
    const u = new URL(e.thumbnail);
    const h = u.hostname.toLowerCase();
    const ok = u.protocol === 'https:' && (h.endsWith('ytimg.com') || h.endsWith('ggpht.com') || h.endsWith('youtube.com'));
    return ok ? u.href : fallback;
  } catch { return fallback; }
}

const fmtTime = (sec) => {
  const v = Math.max(0, Math.round(sec));
  const h = Math.floor(v / 3600), m = Math.floor((v % 3600) / 60), r = v % 60;
  return h ? `${h}:${String(m).padStart(2,'0')}:${String(r).padStart(2,'0')}` : `${m}:${String(r).padStart(2,'0')}`;
};

const takeawaysOf = (e) => Array.isArray(e?.summary?.takeaways) ? e.summary.takeaways : [];

// ── Views ────────────────────────────────────────────────────────────────────
function setView(name) {
  $('app').dataset.view = name;
  // Per-view transients do not survive leaving the view: a stale "no videos
  // left" sitting there after a successful top-up says the opposite of what
  // just happened.
  if (name === 'plans') $('plan-error').textContent = '';
  // Everything behind an open overlay leaves the tab order with it; without
  // this, tabbing walks into the library's hidden delete buttons.
  $('view-library').inert = name !== 'library';
  // A closed overlay parks at translateX(100%). Focus moving into one can still
  // scroll this container even though it is overflow:hidden, which drags the
  // visible view out of frame — so the offset is reset on every transition.
  $('stack').scrollLeft = 0;
  $('view-detail').classList.toggle('is-open', name === 'detail');
  $('view-synthesis').classList.toggle('is-open', name === 'synthesis');
  $('view-settings').classList.toggle('is-open', name === 'settings');
  $('view-plans').classList.toggle('is-open', name === 'plans');
  $('footer-get').hidden = name === 'plans';
  $('view-name').textContent =
    { settings: 'Settings', plans: 'Plans', detail: 'Summary', synthesis: 'Synthesis' }[name] || '';
}

// ── Library + queue ──────────────────────────────────────────────────────────
// Analyses the service worker has in flight right now (see background.js).
// One older than the request timeout belongs to a worker that was shut down
// mid-call and never cleared it.
async function listRunning() {
  try {
    const { running: r = {} } = await chrome.storage.session.get('running');
    return Object.values(r).filter(x => x && x.videoId && Date.now() - x.startedAt < 180000);
  } catch { return []; }
}

async function reload() {
  [entries, queued, collections, running] = await Promise.all([listLibrary(), listQueue(), listCollections(), listRunning()]);
  render();
  await paintStorage();
  // The folder offer depends on how many entries exist, which this just changed
  // — but not before the folder handle is known, or it flashes for folder users.
  if (vaultLoaded) await paintNudge();
}

function matches(e, q) {
  if (activeCollection && e.collectionId !== activeCollection) return false;
  if (!q) return true;
  return `${e.title || ''} ${e.channel || ''}`.toLowerCase().includes(q);
}

// One list. A queued video and a summarized one differ only by what they hold,
// so they sort together by recency and the state chips filter rather than split.
function allItems() {
  const summarizedIds = new Set(entries.map(e => e.videoId));
  const queuedIds = new Set(queued.map(e => e.videoId));
  const runningIds = new Set(running.map(r => r.videoId));
  return [
    ...entries.map(e => ({ ...e, summarized: true, running: runningIds.has(e.videoId), when: e.savedAt })),
    ...queued.filter(e => !summarizedIds.has(e.videoId))
             .map(e => ({ ...e, summarized: false, running: runningIds.has(e.videoId), when: e.addedAt })),
    // A run started from a tab's panel: not saved, not summarized yet, but
    // happening — shown so the popup never says "No summaries yet" over it.
    ...running.filter(r => !summarizedIds.has(r.videoId) && !queuedIds.has(r.videoId))
              .map(r => ({ ...r, summarized: false, running: true, transient: true, when: r.startedAt })),
  ].sort((a, b) => b.when - a.when);
}

function render() {
  const q = $('search').value.trim().toLowerCase();
  const items = allItems();
  const pending = items.filter(e => !e.summarized).length;

  const shown = items.filter(e =>
    matches(e, q) &&
    (activeState === 'all' || (activeState === 'pending' ? !e.summarized : e.summarized)));

  const list = $('library-list');
  list.textContent = '';
  for (const e of shown) list.appendChild(buildRow(e, e.summarized));

  $('library-count').textContent = String(items.length);
  $('pending-count').textContent = pending ? String(pending) : '';
  $('library-head').hidden = items.length === 0;
  $('state-bar').hidden = items.length === 0;
  // Hidden only when there is nothing to search: hiding it while a query is
  // still filtering leaves no way to clear the query, and the library looks
  // broken rather than filtered.
  $('search-row').hidden = items.length <= 6 && !$('search').value.trim();
  $('library-empty').hidden = items.length !== 0;
  $('library-none').hidden = !(items.length > 0 && shown.length === 0);

  renderCollectionBar();
  renderSelectBar();
}

function setState(name) {
  activeState = name;
  for (const b of document.querySelectorAll('.state-chip')) {
    b.classList.toggle('is-active', b.dataset.state === name);
  }
  render();
}

function buildRow(entry, summarized) {
  const li = el('li', 'row' + (summarized ? '' : ' is-queued'));
  if (selected.has(entry.videoId)) li.classList.add('is-selected');
  if (entry.running) li.classList.add('is-running');

  const box = el('button', 'row-check');
  box.type = 'button';
  box.setAttribute('aria-label', 'Select');
  box.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (selected.has(entry.videoId)) selected.delete(entry.videoId);
    else selected.add(entry.videoId);
    batchNote = '';
    li.classList.toggle('is-selected', selected.has(entry.videoId));
    renderSelectBar();
  });

  const thumb = el('div', 'row-thumb');
  const img = el('img');
  img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
  const src = safeThumb(entry);
  if (src) img.src = src;
  thumb.appendChild(img);

  const del = el('button', 'row-del');
  del.type = 'button';
  del.setAttribute('aria-label', summarized ? 'Delete summary' : 'Remove from saved');
  del.appendChild(icon(TRASH, 13));
  del.appendChild(el('span', 'del-label', summarized ? 'Delete?' : 'Remove?'));
  del.addEventListener('click', (ev) => { ev.stopPropagation(); confirmDelete(li, entry, summarized); });

  const main = el('div', 'row-main');
  main.appendChild(el('p', 'row-title', entry.title || 'Untitled video'));
  const meta = el('p', 'row-meta');
  meta.appendChild(el('span', 'row-ch', entry.channel || 'Unknown channel'));
  const sep = el('span', 'sep'); sep.setAttribute('aria-hidden', 'true');
  meta.appendChild(sep);
  meta.appendChild(el('span', 'mono', relativeTime(summarized ? entry.savedAt : (entry.addedAt || entry.startedAt))));
  main.appendChild(meta);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const bits = [];
  if (entry.summary) bits.push('Summary');
  if (entry.chapters?.length) bits.push(plural(entry.chapters.length, 'chapter'));
  if (entry.clips?.length) bits.push(plural(entry.clips.length, 'clip'));
  main.appendChild(el('p', 'row-pts', bits.length ? bits.join(' · ') : (entry.running ? 'Summarizing…' : 'Not summarized')));

  // A run in flight is neither selectable nor removable: there is nothing
  // saved to act on yet. The box stays as a spacer so the columns line up.
  if (entry.transient) { box.disabled = true; box.style.visibility = 'hidden'; }
  li.append(box, thumb, main);
  if (!entry.transient) li.appendChild(del);

  const open = () => {
    if (summarized) return openDetail(entry);
    const url = safeWatchUrl(entry);
    if (url) chrome.tabs.create({ url });
  };
  li.addEventListener('click', (ev) => { if (!ev.target.closest('.row-del, .row-check')) open(); });
  // Keyboard users could reach the checkbox and the delete button but never
  // the summary itself, which is the one thing the row is for.
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  li.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    if (ev.target !== li) return;
    ev.preventDefault();
    open();
  });
  return li;
}

function clearConfirm() {
  if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
  for (const n of document.querySelectorAll('.row.is-confirming')) n.classList.remove('is-confirming');
}

async function confirmDelete(li, entry, summarized) {
  if (!li.classList.contains('is-confirming')) {
    clearConfirm();
    li.classList.add('is-confirming');
    confirmTimer = setTimeout(() => li.classList.remove('is-confirming'), 3000);
    return;
  }
  clearConfirm();
  selected.delete(entry.videoId);
  await (summarized ? deleteFromLibrary(entry.videoId) : removeFromQueue(entry.videoId));
  await reload();
}

// ── Collections ──────────────────────────────────────────────────────────────
function chip(label, active, onClick, extraClass) {
  const b = el('button', 'coll-chip' + (active ? ' is-active' : '') + (extraClass ? ' ' + extraClass : ''), label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function renderCollectionBar() {
  const bar = $('collection-bar');
  bar.textContent = '';
  bar.hidden = entries.length + queued.length === 0;
  if (bar.hidden) return;

  bar.appendChild(chip('All', !activeCollection, () => { activeCollection = null; render(); }));
  for (const c of collections) {
    const active = activeCollection === c.id;
    const node = chip(c.name, active, () => {
      activeCollection = active ? null : c.id;
      render();
    });
    // Only the open collection offers this, so the bar stays quiet and a
    // delete takes a deliberate selection first.
    if (active) node.appendChild(collectionDelete(c));
    bar.appendChild(node);
  }
  bar.appendChild(chip('+ New', false, (ev) => inlineNew(ev.currentTarget), 'is-add'));
}

// Deleting a collection only unfiles its videos — nothing in the library is
// lost — but it is still irreversible, so it takes two presses like a row
// delete does. Without any delete at all, a collection made by a typo was
// permanent and the chips stacked up until they pushed the library off screen.
function collectionDelete(c) {
  const x = el('button', 'coll-chip-del', '×');
  x.type = 'button';
  x.title = `Delete "${c.name}" — the videos stay in your library`;
  x.setAttribute('aria-label', `Delete collection ${c.name}`);
  let armed = false;
  let timer = null;
  x.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    if (!armed) {
      armed = true;
      x.textContent = 'Delete?';
      x.classList.add('is-confirming');
      timer = setTimeout(() => {
        armed = false;
        x.textContent = '×';
        x.classList.remove('is-confirming');
      }, 3000);
      return;
    }
    clearTimeout(timer);
    await deleteCollection(c.id);
    activeCollection = null;
    collections = await listCollections();
    await reload();
  });
  return x;
}

// A native prompt() renders outside the popup window and can dismiss it, so
// collection creation happens inline.
function inlineNew(hostChip, after) {
  const input = el('input', 'coll-new-input');
  input.type = 'text'; input.placeholder = 'Collection name'; input.maxLength = 40;
  hostChip.replaceWith(input);
  input.focus();

  let settled = false;
  const finish = async (commit) => {
    if (settled) return;
    settled = true;
    const name = input.value.trim();
    if (commit && name) { await createCollection(name.slice(0, 40)); collections = await listCollections(); }
    render();
    if (after) after();
  };
  input.addEventListener('keydown', (ev) => {
    // Stopped here, or Escape also reaches the view handler and cancelling a
    // mistyped name closes the summary being read behind it.
    if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); finish(true); }
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); }
  });
  // Clicking away cancels. Committing on blur saved half-typed and accidental
  // names, and swallowed the click that caused it.
  input.addEventListener('blur', () => finish(false));
}

function renderDetailCollections() {
  const wrap = $('detail-coll-chips');
  wrap.textContent = '';
  if (!currentEntry) return;
  for (const c of collections) {
    const on = currentEntry.collectionId === c.id;
    wrap.appendChild(chip(c.name, on, async () => {
      const next = on ? null : c.id;
      await assignToCollection(currentEntry.videoId, next);
      currentEntry.collectionId = next;
      await reload();
      renderDetailCollections();
    }));
  }
  wrap.appendChild(chip('+ New', false, (ev) => inlineNew(ev.currentTarget, renderDetailCollections), 'is-add'));
}

// ── Selection ────────────────────────────────────────────────────────────────
function selectedEntries() {
  const byId = new Map(allItems().map(e => [e.videoId, e]));
  return [...selected].map(id => byId.get(id)).filter(Boolean);
}

function renderSelectBar() {
  const bar = $('select-bar');
  bar.hidden = selected.size === 0;
  if (bar.hidden) { $('collect-picker').hidden = true; return; }

  const picked = selectedEntries();
  const pending = picked.filter(e => !e.summarized).length;
  const done = picked.length - pending;

  $('select-count').textContent = `${picked.length} selected`;

  const sum = $('act-summarize');
  // Mid-batch the label is the progress counter, which summarizeSelected owns.
  if (batchRunning) {
    sum.disabled = true;
  } else {
    sum.disabled = pending === 0;
    sum.textContent = pending ? `Summarize ${pending}` : 'All summarized';
  }

  const comb = $('act-combine');
  comb.disabled = done < 2 || done > MAX_COMBINE || combineRunning;
  // The result is kept by the service worker, so saying so is honest as well
  // as reassuring: a half-minute of a disabled button with no label change
  // reads as a hang.
  comb.textContent = combineRunning ? 'Combining…' : (done >= 2 ? `Combine ${done}` : 'Combine');

  // The price note wins while there is something to summarize: that is the
  // button about to spend credits. The combine hint can wait one click.
  $('select-note').textContent =
    batchNote ? batchNote
    : done > MAX_COMBINE ? `Max ${MAX_COMBINE} to combine`
    : pending ? 'Over 15 min counts as 2'
    : done === 1 ? 'Combine needs 2 summaries' : '';
}

// A video is paid wholly from the free or wholly from the paid balance, never
// both, so refusing one that counts as 2 says nothing about the next one.
function canAffordOne(a) {
  return (a?.free ?? 0) >= 1 || Boolean(a?.linked && typeof a.paid === 'number' && a.paid >= 1);
}

async function summarizeSelected() {
  if (batchRunning) return;
  const picked = selectedEntries().filter(e => !e.summarized);
  if (!picked.length) return;
  batchRunning = true;
  batchNote = '';
  const btn = $('act-summarize');
  btn.disabled = true;
  let n = 0, done = 0, needsTwo = 0, failed = 0, gone = 0;
  let stoppedBy = null;
  try {
    for (const e of picked) {
      btn.textContent = `Summarizing ${++n}/${picked.length}…`;
      // Deleted or deselected while earlier ones ran: summarizing it anyway
      // would count a video the user took back.
      if (!selected.has(e.videoId) || !await isQueued(e.videoId)) { gone++; continue; }
      try {
        // The service worker writes the library itself, so a summary that was
        // paid for survives this popup being closed mid-request.
        const res = await chrome.runtime.sendMessage({ type: 'SUMMARIZE_WITH_URL', videoId: e.videoId, entry: e });
        if (res?.summary) {
          done++;
        } else if (PAYWALL.has(res?.error)) {
          // The shared-network cap blocks every free video alike, and a refused
          // video that counts as 1 means nothing cheaper is left to try.
          if (res.error !== 'RATE_LIMITED_NETWORK' && res.needed !== 1 && canAffordOne(res.account)) {
            needsTwo++;
            continue;
          }
          stoppedBy = res.error;
          break;
        } else {
          failed++;
        }
      } catch { failed++; /* one failure should not abort the batch */ }
    }
  } finally {
    batchRunning = false;
    renderSelectBar();
  }

  const total = picked.length - gone;
  const bits = [stoppedBy ? `${done} of ${total} done` : `${done} done`];
  // Each of these counts as 2 and only 1 was left, so length is the reason.
  if (needsTwo) bits.push(`${needsTwo} skipped (over 15 min)`);
  if (failed) bits.push(`${failed} failed`);
  batchNote = total ? bits.join(' · ') : '';

  await reload();
  await loadAccount();
  // Running out mid-batch is the one failure worth interrupting for: every
  // remaining video would fail the same way.
  if (stoppedBy) {
    setView('plans');
    $('plan-error').textContent = `${ERRORS[stoppedBy]} ${batchNote}`;
  }
}

async function combineSelected() {
  if (combineRunning) return;
  const picked = selectedEntries().filter(e => e.summarized);
  if (picked.length < 2 || picked.length > MAX_COMBINE) return;
  combineRunning = true;
  renderSelectBar();
  synthesis = null;
  $('synth-body').hidden = true;
  $('synth-error').hidden = true;
  $('synth-loading').hidden = false;
  setView('synthesis');
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({
      type: 'SYNTHESIZE',
      entries: picked.map(e => ({ videoId: e.videoId, title: e.title, channel: e.channel, summary: e.summary })),
    });
  } catch { /* shown below as a generic failure */ }
  combineRunning = false;
  renderSelectBar();

  if (res?.synthesis) {
    synthesis = { data: res.synthesis, sources: picked };
    renderSynthesis();
    // The background keeps the result for a popup that closed mid-run. Left
    // unseen only if the user already backed out of this view.
    if ($('app').dataset.view === 'synthesis') markSynthesisSeen().catch(() => {});
  } else {
    $('synth-loading').hidden = true;
    $('synth-error-msg').textContent = errorText(res);
    $('synth-error').hidden = false;
  }
  loadAccount();
}

const SYNTH_KEY = 'last_synthesis';
const SYNTH_FRESH_MS = 86_400_000;

async function markSynthesisSeen() {
  const { [SYNTH_KEY]: s } = await chrome.storage.local.get(SYNTH_KEY).catch(() => ({}));
  if (s && s.seen === false) await chrome.storage.local.set({ [SYNTH_KEY]: { ...s, seen: true } });
}

// A popup closes the moment it loses focus, taking a running combine's reply
// with it. The background saves that result, and it is shown here once.
async function openPendingSynthesis() {
  const { [SYNTH_KEY]: s } = await chrome.storage.local.get(SYNTH_KEY).catch(() => ({}));
  if (!s || s.seen !== false || $('app').dataset.view !== 'library') return;
  const at = s.at ?? s.createdAt ?? s.savedAt;
  const data = s.synthesis ?? s.data;
  if (!(Date.now() - at < SYNTH_FRESH_MS) || !data || typeof data !== 'object') return;
  const sources = [s.sources, s.entries].find(Array.isArray) || [];
  await chrome.storage.local.set({ [SYNTH_KEY]: { ...s, seen: true } });
  synthesis = { data, sources };
  $('synth-error').hidden = true;
  renderSynthesis();
  setView('synthesis');
}

function renderCollectPicker() {
  const wrap = $('collect-picker');
  wrap.textContent = '';
  const assign = async (id) => {
    for (const vid of selected) await assignToCollection(vid, id);
    $('collect-picker').hidden = true;
    await reload();
  };
  for (const c of collections) wrap.appendChild(chip(c.name, false, () => assign(c.id)));
  wrap.appendChild(chip('None', false, () => assign(null)));
  wrap.appendChild(chip('+ New', false, (ev) => inlineNew(ev.currentTarget, () => {
    renderCollectPicker();
    $('collect-picker').hidden = false;
  }), 'is-add'));
}

// ── Detail ───────────────────────────────────────────────────────────────────
function openDetail(entry) {
  currentEntry = entry;
  const thumb = safeThumb(entry);
  const img = $('detail-thumb');
  if (thumb) img.src = thumb; else img.removeAttribute('src');
  $('detail-title').textContent = entry.title || 'Untitled video';
  $('detail-channel').textContent = entry.channel || 'Unknown channel';
  $('detail-time').textContent = relativeTime(entry.savedAt);

  const list = $('detail-takeaways');
  list.textContent = '';
  takeawaysOf(entry).forEach((t, i) => {
    const li = el('li');
    li.appendChild(el('span', 'num mono', String(i + 1)));
    li.appendChild(el('span', null, String(t)));
    list.appendChild(li);
  });
  $('detail-count').textContent = String(takeawaysOf(entry).length);
  $('detail-full').textContent = entry.summary?.fullSummary || '';
  // The headings go with the content they label, the way chapters and clips
  // already do; otherwise two empty sections argue with the empty state below
  // them and it reads as a rendering failure.
  const hasSummary = Boolean(entry.summary);
  $('detail-takeaways-block').hidden = !hasSummary;
  $('detail-full-block').hidden = !hasSummary;
  $('detail-no-summary').hidden = hasSummary;

  renderDetailChapters(entry);
  renderDetailClips(entry);
  selectDetailTab('summary');
  renderDetailCollections();
  $('detail-body').scrollTop = 0;
  setView('detail');
}

function selectDetailTab(name) {
  for (const b of document.querySelectorAll('.d-tab')) b.classList.toggle('is-active', b.dataset.dtab === name);
  for (const p of document.querySelectorAll('.d-panel')) p.hidden = p.dataset.dpanel !== name;
}

function openAt(entry, sec) {
  const base = safeWatchUrl(entry);
  if (!base) return;
  // Set as a parameter, not appended: a youtu.be URL has no query string yet.
  const u = new URL(base);
  u.searchParams.set('t', `${Math.max(0, Math.round(sec))}s`);
  chrome.tabs.create({ url: u.href });
}

function renderDetailChapters(entry) {
  const list = $('detail-chapters');
  list.textContent = '';
  const items = Array.isArray(entry.chapters) ? entry.chapters : [];
  $('detail-no-chapters').hidden = items.length > 0;
  for (const c of items) {
    const li = el('li', 'd-chapter');
    const jump = el('button', 'd-ts mono', fmtTime(c.startSec));
    jump.type = 'button';
    jump.addEventListener('click', () => openAt(entry, c.startSec));
    const body = el('div');
    body.appendChild(el('p', 'd-chapter-title', c.title));
    body.appendChild(el('p', 'd-chapter-detail', c.detail));
    li.append(jump, body);
    list.appendChild(li);
  }
}

function renderDetailClips(entry) {
  const list = $('detail-clips');
  list.textContent = '';
  const items = Array.isArray(entry.clips) ? entry.clips : [];
  $('detail-no-clips').hidden = items.length > 0;
  for (const c of items) {
    const li = el('li', 'd-clip');
    const head = el('div', 'd-clip-head');
    const range = el('button', 'd-ts mono', `${fmtTime(c.startSec)} – ${fmtTime(c.endSec)}`);
    range.type = 'button';
    range.addEventListener('click', () => openAt(entry, c.startSec));
    head.appendChild(range);
    if (c.replayBacked) head.appendChild(el('span', 'd-clip-replay', 'Most replayed'));
    head.appendChild(el('span', 'd-clip-score mono', String(Math.round(c.score))));
    li.appendChild(head);
    li.appendChild(el('p', 'd-clip-hook', c.hook));
    li.appendChild(el('p', 'd-clip-why', c.why));
    li.appendChild(el('p', 'd-clip-caption', c.caption));
    list.appendChild(li);
  }
}

const slug = (s) => (s || '').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60);

function formatText(e) {
  return `${e.title}\n${safeWatchUrl(e)}\n\nKEY TAKEAWAYS\n${takeawaysOf(e).map(t => `• ${t}`).join('\n')}\n\nSUMMARY\n${e.summary?.fullSummary || ''}`;
}

function formatMarkdown(e) {
  return `# ${e.title}\n\n${e.channel ? `**${e.channel}**  \n` : ''}[Watch on YouTube](${safeWatchUrl(e)})\n\n## Key takeaways\n\n${takeawaysOf(e).map(t => `- ${t}`).join('\n')}\n\n## Summary\n\n${e.summary?.fullSummary || ''}\n`;
}

function download(name, body, mime) {
  const blob = new Blob([body], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

function flash(btn, label) {
  const original = btn.textContent;
  btn.textContent = label;
  setTimeout(() => { btn.textContent = original; }, 1500);
}

// ── Synthesis ────────────────────────────────────────────────────────────────
function sourceChips(indexes, sources) {
  const wrap = el('span', 'src-chips');
  for (const i of indexes || []) {
    const s = sources[i];
    if (!s) continue;
    const c = el('span', 'src-chip', String(i + 1));
    c.title = s.title || '';
    wrap.appendChild(c);
  }
  return wrap;
}

function renderSynthesis() {
  const { data, sources } = synthesis;
  $('synth-loading').hidden = true;
  $('synth-overview').textContent = data.overview || '';

  const themes = $('synth-themes');
  themes.textContent = '';
  (data.themes || []).forEach((t, i) => {
    const li = el('li');
    li.appendChild(el('span', 'num mono', String(i + 1)));
    const body = el('span');
    body.appendChild(el('strong', 'theme-title', t.title));
    body.appendChild(el('span', 'theme-detail', t.detail));
    body.appendChild(sourceChips(t.sources, sources));
    li.appendChild(body);
    themes.appendChild(li);
  });
  $('synth-theme-count').textContent = String((data.themes || []).length);

  const conflicts = $('synth-conflicts');
  conflicts.textContent = '';
  for (const c of data.conflicts || []) {
    const li = el('li', 'conflict');
    li.appendChild(el('p', 'conflict-topic', c.topic));
    li.appendChild(el('p', 'conflict-detail', c.detail));
    li.appendChild(sourceChips(c.sources, sources));
    conflicts.appendChild(li);
  }
  $('synth-conflicts-block').hidden = !(data.conflicts || []).length;

  const gaps = $('synth-gaps');
  gaps.textContent = '';
  for (const g of data.gaps || []) gaps.appendChild(el('li', 'gap', g));
  $('synth-gaps-block').hidden = !(data.gaps || []).length;

  $('synth-body').hidden = false;
}

function synthesisText() {
  if (!synthesis) return '';
  const { data, sources } = synthesis;
  const L = ['OVERVIEW', data.overview, ''];
  if (data.themes?.length) { L.push('THEMES'); data.themes.forEach((t, i) => L.push(`${i + 1}. ${t.title} — ${t.detail}`)); L.push(''); }
  if (data.conflicts?.length) { L.push('DISAGREEMENTS'); data.conflicts.forEach(c => L.push(`• ${c.topic}: ${c.detail}`)); L.push(''); }
  if (data.gaps?.length) { L.push('GAPS'); data.gaps.forEach(g => L.push(`• ${g}`)); L.push(''); }
  L.push('SOURCES');
  sources.forEach((s, i) => L.push(`[${i + 1}] ${s.title}`));
  return L.join('\n');
}

// ── Plan and balance ─────────────────────────────────────────────────────────
const PAYWALL = new Set(['LIMIT_REACHED', 'NO_CREDITS', 'RATE_LIMITED_NETWORK']);
const ERRORS = {
  LIMIT_REACHED: 'Free videos used up.',
  NO_CREDITS: 'No videos left.',
  RATE_LIMITED_NETWORK: 'Network free limit reached.',
  RATE_LIMITED: 'Too many tries. Try later.',
  BILLING_UNAVAILABLE: 'Checkout is down. Try again shortly.',
  NETWORK: 'No connection. Check your internet.',
  SIGNIN_CANCELLED: 'Sign-in was cancelled.',
  SIGNIN_FAILED: "Sign-in didn't complete. Try again.",
  SIGNIN_UNAVAILABLE: 'Sign-in is unavailable right now.',
  TIMEOUT: 'Took too long. Try again.',
  AUTH_REQUIRED: 'Sign in to buy.',
  AUTH_EXPIRED: 'Signed out. Sign in again to buy.',
  NEED_TWO_VIDEOS: 'Select two summarized videos.',
  TOO_MANY_VIDEOS: `Max ${MAX_COMBINE} videos.`,
  UPSTREAM_FAILED: 'No response. Try again.',
  CAPACITY: 'Busy right now. Try again shortly.',
  IN_PROGRESS: 'Already running. Try again shortly.',
  MODEL_DECLINED: 'The AI declined this. Try in a few hours.',
  TRUNCATED_RESPONSE: 'Answer cut off. Try again.',
  BAD_JSON: 'Unreadable answer. Try again.',
  BAD_SHAPE: 'Unreadable answer. Try again.',
  EMPTY_RESPONSE: 'Empty answer. Try again.',
  NOT_LINKED: 'No purchase on this browser yet.',
  BAD_PLAN: 'Plan unavailable. Pick another.',
  ALREADY_SUBSCRIBED: 'Already subscribed. Use Manage plan.',
};
const GENERIC_ERROR = 'Something went wrong. Try again.';

// Users never see a raw code. "Not counted" is only ever the server's word:
// `charged` is 0 exactly when nothing was kept, and a paywall never charged.
function errorText(res) {
  const code = typeof res === 'string' ? res : res?.error;
  const text = ERRORS[code] || GENERIC_ERROR;
  return res?.charged === 0 && !PAYWALL.has(code) ? `${text} Not counted.` : text;
}

const PLAN_NAMES = { starter: 'Starter', standard: 'Standard', pro: 'Pro' };
const LIVE = new Set(['active', 'on_hold', 'past_due']);

function shortDate(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
}

// The plan's state in two words, so a held or overdue plan never reads as
// "renews" when it may not.
function planState(a) {
  if (a.status === 'on_hold') return 'on hold';
  if (a.status === 'past_due') return 'payment due';
  return a.renewsAt ? `renews ${shortDate(a.renewsAt)}` : '';
}

function paintPlan() {
  const a = account || { free: FREE_CREDITS, freeLimit: FREE_CREDITS, signedIn: false, email: null, linked: false, paid: null };
  // A linked balance of null means "not known right now". It shows as "…" and
  // no total is claimed, so a paying user never sees a false zero.
  const paidKnown = !a.linked || typeof a.paid === 'number';
  const paid = a.linked && paidKnown ? a.paid : 0;
  const subscribed = a.linked && LIVE.has(a.status) && PLAN_NAMES[a.plan];
  const total = paid + a.free;
  const shown = paidKnown ? total : '…';
  const left = `${shown} video${shown === 1 ? '' : 's'} left`;

  $('app').classList.toggle('is-paid', Boolean(a.linked));
  $('pro-badge').hidden = !subscribed;
  $('pro-badge').textContent = subscribed ? PLAN_NAMES[a.plan] : '';

  // Lead with what the user has: the plan they pay for, else what they hold.
  const limit = a.freeLimit || FREE_CREDITS;
  $('plan-label').textContent = subscribed ? 'Current plan' : 'Balance';
  $('plan-name').textContent = subscribed ? PLAN_NAMES[a.plan] : a.linked ? left : 'Free';
  const bits = [];
  if (subscribed) bits.push(left, planState(a));
  else if (!a.linked) {
    bits.push(`${a.free} of ${limit} free`);
    if (a.free < limit && a.resetsOn) bits.push(`resets ${shortDate(a.resetsOn)}`);
  }
  $('plan-sub').textContent = bits.filter(Boolean).join(' · ');
  $('plan-text').title = a.linked ? `${paidKnown ? paid : '…'} paid · ${a.free} of ${limit} free this month` : '';
  $('plan-manage').hidden = !subscribed;
  // With a plan, the only thing left to buy is a Pack.
  $('plans-label').textContent = subscribed ? 'Top up' : 'Plans';
  $('plan-failed').hidden = a.checkout !== 'failed';
  // The meter measures the free allowance; a paid balance has no ceiling to fill.
  $('plan-meter').parentElement.hidden = Boolean(a.linked);
  $('plan-meter').style.width = a.linked
    ? '100%'
    : `${Math.round((a.free / (a.freeLimit || FREE_CREDITS)) * 100)}%`;

  const list = $('plan-list');
  list.textContent = '';
  for (const p of PLANS) {
    // A second subscription would bill twice; switching happens in "Manage plan".
    if (subscribed) continue;
    // The one-off pack goes under the plans, not beside them — the sidebar's
    // reasoning applies here too: $6 once next to $5 a month reads as a mistake.
    if (p.per === 'once') continue;
    const b = el('button', 'plan' + (p.best ? ' is-best' : ''));
    b.type = 'button';
    b.appendChild(el('span', 'plan-name', p.name));
    b.appendChild(el('span', 'plan-credits', `${p.credits} videos`));
    const price = el('span', 'plan-price', p.price);
    price.appendChild(el('small', null, p.per === 'once' ? ' once' : p.per));
    b.title = p.per === 'once' ? `${p.credits} videos, once. Use within a year.` : `${p.credits} videos every month.`;
    b.appendChild(price);
    b.addEventListener('click', () => billing(b, { type: 'CHECKOUT', plan: p.id }));
    list.appendChild(b);
  }

  // Under the card, not inside it, as in the sidebar. A subscriber sees no plans
  // above it, so there is nothing for "or" to follow.
  const pack = PLANS.find(p => p.per === 'once');
  const packWrap = $('plan-pack');
  packWrap.textContent = '';
  packWrap.hidden = true;
  if (pack) {
    const label = subscribed
      ? `Buy ${pack.credits} more videos once — ${pack.price}`
      : `or buy ${pack.credits} videos once, no subscription — ${pack.price}`;
    const link = el('button', 'plan-link', label);
    link.type = 'button';
    link.title = `${pack.credits} videos for one payment. Use them within a year.`;
    link.addEventListener('click', () => billing(link, { type: 'CHECKOUT', plan: pack.id }));
    packWrap.appendChild(link);
    packWrap.hidden = false;
  }

  paintCreditNudge(a, paidKnown ? total : null);
  $('settings-credits-text').textContent =
    subscribed ? `${PLAN_NAMES[a.plan]} · ${shown} left`
    : a.linked ? left
    : `${a.free} of ${limit} free`;

  const fc = $('footer-credits');
  fc.textContent = '';
  fc.appendChild(el('span', 'n', String(shown)));
  fc.append(a.linked ? ` video${shown === 1 ? '' : 's'} left` : ` of ${limit} free`);
  $('footer-get').textContent = subscribed ? 'Top up' : 'Get more';
  paintAccount();
}


// Shown on the home screen only when it matters: the last free video, none
// left, or a paid balance about to run out. Otherwise the library stays clean.
function paintCreditNudge(a, total) {
  const box = $('credit-nudge');
  const monthly = PLANS.find(p => p.per !== 'once');
  const from = monthly ? `Plans from ${monthly.price}${monthly.per}` : '';
  let title = '';
  let body = '';
  if (!a.linked && a.free === 0) {
    const back = shortDate(a.resetsOn);
    title = 'No free videos left';
    body = back ? `Resets ${back}` : from;
  } else if (!a.linked && a.free === 1) {
    title = '1 free video left';
    body = from;
  } else if (a.linked && total !== null && total <= 3) {
    title = total === 0 ? 'No videos left' : `${total} video${total === 1 ? '' : 's'} left`;
    body = a.status === 'active' && a.renewsAt ? `Renews ${shortDate(a.renewsAt)}` : '';
  }
  box.hidden = !title;
  // The nudge carries the offer; the footer button steps back so the view
  // never shows two identical calls to action.
  $('app').classList.toggle('has-credit-nudge', Boolean(title));
  $('credit-nudge-title').textContent = title;
  $('credit-nudge-body').textContent = body;
  // Matches whatever the plans screen calls it, so one screen never offers the
  // same destination under two names.
  $('credit-nudge-go').textContent = a.linked ? 'Top up' : 'Get more';
  // One nudge at a time; the balance one is the more urgent.
  if (title) $('vault-nudge').hidden = true;
}

async function billing(btn, message) {
  $('plan-error').textContent = '';
  btn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage(message);
    if (res?.error) $('plan-error').textContent = errorText(res);
  } catch {
    $('plan-error').textContent = GENERIC_ERROR;
  } finally {
    btn.disabled = false;
  }
}

// Which Google account a purchase would belong to. Nothing to do before
// buying: the sign-in happens on the way to the payment page.
function paintAccount() {
  const who = $('account-who');
  const out = $('account-signout');
  if (!who || !out) return;
  const signedIn = Boolean(account && account.signedIn);
  who.textContent = signedIn
    ? (account.email ? `Signed in as ${account.email}` : 'Signed in with Google')
    : 'Your plan follows your Google account, on any computer';
  out.hidden = !signedIn;
}

async function signOutAccount() {
  const out = $('account-signout');
  out.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'SIGN_OUT' });
    account = await chrome.runtime.sendMessage({ type: 'GET_ACCOUNT' });
    paintPlan();
  } catch { /* the stored session is dropped either way on the next call */ }
  finally { out.disabled = false; }
}

// Shows what is stored at once, then corrects it from the server — the
// popup should never open on a spinner.
async function loadAccount() {
  account = await chrome.runtime.sendMessage({ type: 'GET_ACCOUNT' }).catch(() => null);
  paintPlan();
  const fresh = await chrome.runtime.sendMessage({ type: 'REFRESH_ACCOUNT' }).catch(() => null);
  if (fresh && typeof fresh.free === 'number') { account = fresh; paintPlan(); }
}

// ── Markdown folder ──────────────────────────────────────────────────────────
let vaultHandle = null;
let vaultLoaded = false; // true once initVault has read the stored folder handle

async function paintStorage() {
  const { bytes, pressure } = await vault.storageUsed();
  const pct = Math.min(100, Math.round(pressure * 100));
  $('storage-label').textContent = `${vault.formatBytes(bytes)} in Chrome`;
  const bar = $('storage-meter');
  bar.style.width = `${Math.max(2, pct)}%`;
  bar.style.background = pct >= 85 ? 'var(--yts-danger)' : pct >= 60 ? 'var(--yts-gold-400)' : 'var(--yts-em-400)';

  // Storage is uncapped, so this only matters once it is big enough to slow
  // the profile down — and then the folder is the honest remedy.
  if (pct >= 60 && !vaultHandle) {
    paintVault('Filling up — connect a folder.');
  }
}

async function paintNudge() {
  const show = vault.isSupported() && await vault.shouldNudge(entries.length, Boolean(vaultHandle));
  // The credit nudge outranks this one; never stack two banners.
  $('vault-nudge').hidden = !show || !$('credit-nudge').hidden;
}

function paintVault(status) {
  const supported = vault.isSupported();
  $('vault-group').hidden = !supported;
  if (!supported) return;

  const on = Boolean(vaultHandle);
  $('vault-name').textContent = on ? vaultHandle.name : '';
  $('vault-choose').hidden = on;
  $('vault-sync').hidden = !on;
  $('vault-forget').hidden = !on;
  if (status !== undefined) $('vault-status').textContent = status;
}

async function initVault() {
  if (!vault.isSupported()) { vaultLoaded = true; return paintVault(); }
  vaultHandle = await vault.getFolder().catch(() => null);
  vaultLoaded = true;
  paintVault(vaultHandle ? '' : 'Not connected');

  // Silent catch-up on open. Without permission we say so rather than failing
  // quietly, because the user's files would otherwise drift out of date unseen.
  if (vaultHandle) {
    if (await vault.folderReady(vaultHandle)) await syncVault(true);
    else paintVault('Press Export all to reconnect.');
  }
}

async function chooseVault() {
  try {
    vaultHandle = await vault.chooseFolder();
    paintVault('');
    $('vault-nudge').hidden = true;
    await syncVault();
  } catch {
    paintVault('No folder chosen.');
  }
}

async function syncVault(silent = false) {
  if (!vaultHandle) return;
  if (!await vault.folderReady(vaultHandle, { prompt: !silent })) {
    return paintVault('No access. Press Export all to retry.');
  }
  if (!silent) paintVault('Writing…');

  const { written, failed } = await vault.syncAll(vaultHandle, entries);
  paintVault(
    written === 0 && failed === 0 ? 'Nothing to export yet.'
    : failed ? `${written} written, ${failed} failed.`
    : `${written} file${written === 1 ? '' : 's'} synced`
  );
}

async function forgetVault() {
  await vault.forgetFolder();
  vaultHandle = null;
  paintVault('Disconnected. Files kept.');
}

// ── Wiring ───────────────────────────────────────────────────────────────────
function wire() {
  // #stack only ever shows one view at a time, but the browser will still
  // scroll it sideways to reveal something focused inside a view that is
  // sliding in. That has shoved the popup off-screen three times, so the
  // container is pinned rather than patched call by call.
  $('stack').addEventListener('scroll', () => { if ($('stack').scrollLeft) $('stack').scrollLeft = 0; });
  $('nav-settings').addEventListener('click', () => setView('settings'));
  $('nav-back').addEventListener('click', () => setView('library'));

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if ($('app').dataset.view !== 'library') return setView('library');
    if ($('search').value) { $('search').value = ''; render(); }
  });

  $('search').addEventListener('input', render);
  for (const b of document.querySelectorAll('.state-chip')) {
    b.addEventListener('click', () => setState(b.dataset.state));
  }
  document.addEventListener('click', (ev) => { if (!ev.target.closest('.row')) clearConfirm(); });

  $('act-summarize').addEventListener('click', summarizeSelected);
  $('act-combine').addEventListener('click', combineSelected);
  $('act-collect').addEventListener('click', () => {
    const p = $('collect-picker');
    const open = p.hidden;
    if (open) renderCollectPicker();
    p.hidden = !open;
  });

  $('detail-copy').addEventListener('click', async (ev) => {
    if (!currentEntry) return;
    await navigator.clipboard.writeText(formatText(currentEntry));
    flash(ev.currentTarget, 'Copied');
  });
  $('detail-txt').addEventListener('click', () => currentEntry && download(`${slug(currentEntry.title) || currentEntry.videoId}.txt`, formatText(currentEntry), 'text/plain'));
  $('detail-md').addEventListener('click', () => currentEntry && download(`${slug(currentEntry.title) || currentEntry.videoId}.md`, formatMarkdown(currentEntry), 'text/markdown'));
  $('detail-open').addEventListener('click', () => {
    const url = currentEntry && safeWatchUrl(currentEntry);
    if (url) chrome.tabs.create({ url });
  });

  for (const b of document.querySelectorAll('.d-tab')) {
    b.addEventListener('click', () => selectDetailTab(b.dataset.dtab));
  }

  $('synth-copy').addEventListener('click', async (ev) => {
    await navigator.clipboard.writeText(synthesisText());
    flash(ev.currentTarget, 'Copied');
  });

  $('nudge-go').addEventListener('click', async () => {
    setView('settings');
    await chooseVault();
  });
  $('nudge-no').addEventListener('click', async () => {
    await vault.dismissNudge();
    $('vault-nudge').hidden = true;
  });

  $('vault-choose').addEventListener('click', chooseVault);
  $('vault-sync').addEventListener('click', () => syncVault());
  $('vault-forget').addEventListener('click', forgetVault);

  // Plans live on their own screen: nobody should have to find them inside
  // Settings. Every "get more" entry point lands here.
  for (const id of ['footer-get', 'credit-nudge-go', 'settings-plans']) {
    $(id).addEventListener('click', () => setView('plans'));
  }
  $('plan-manage').addEventListener('click', (ev) => billing(ev.currentTarget, { type: 'OPEN_PORTAL' }));
  $('account-signout').addEventListener('click', signOutAccount);
}

async function init() {
  wire();
  setView('library');

  if (location.hash === '#plans') setView('plans');

  loadAccount();
  await reload();
  // A deep link to Plans wins; the result keeps until the next ordinary open.
  if (location.hash !== '#plans') await openPendingSynthesis().catch(() => {});
  await initVault();
  await paintStorage();
  await paintNudge();
}

init();

// Runs finishing in a tab or the worker change the library, the queue and the
// running set while this is open; the list follows without a reopen. Mid-batch
// the rows refresh too, but the progress label is the batch's own.
let reloadTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.account && changes.account.newValue) {
    account = changes.account.newValue;
    paintPlan();
  }
  const listChanged = (area === 'local' && (changes.library || changes.queue)) || (area === 'session' && changes.running);
  if (!listChanged) return;
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => { reload().catch(() => {}); }, 150);
});
