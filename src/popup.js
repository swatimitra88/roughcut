/* Roughcut — toolbar popup.
   Every value originating from a YouTube page (title, channel, thumbnail, watch
   URL, summary text) is untrusted: it is written with textContent only, never
   innerHTML, and every URL is re-validated against an allowlist before use. */

import { listLibrary, deleteFromLibrary, relativeTime, saveToLibrary } from './lib/library.js';
import {
  listQueue, removeFromQueue,
  listCollections, createCollection, assignToCollection,
} from './lib/collections.js';
import { getProStatus } from './lib/storage.js';
import { FREE_PER_MONTH } from './lib/api.js';
import * as vault from './lib/vault.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TRASH = ['M3 4.5h10', 'M6.4 4.5V3.2h3.2v1.3', 'M4.5 4.5l.55 7.9a1 1 0 0 0 1 .93h3.9a1 1 0 0 0 1-.93l.55-7.9'];
const $ = (id) => document.getElementById(id);

let entries = [];
let queued = [];
let collections = [];
let activeState = 'all';
let activeCollection = null;
let currentEntry = null;
let synthesis = null;
let isPro = false;
let remaining = FREE_PER_MONTH;
let confirmTimer = null;
const selected = new Set();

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
  // A closed overlay parks at translateX(100%). Focus moving into one can still
  // scroll this container even though it is overflow:hidden, which drags the
  // visible view out of frame — so the offset is reset on every transition.
  $('stack').scrollLeft = 0;
  $('view-detail').classList.toggle('is-open', name === 'detail');
  $('view-synthesis').classList.toggle('is-open', name === 'synthesis');
  $('view-settings').classList.toggle('is-open', name === 'settings');
  $('view-name').textContent =
    name === 'settings' ? 'Settings' : name === 'detail' ? 'Summary' : name === 'synthesis' ? 'Synthesis' : '';
}

// ── Library + queue ──────────────────────────────────────────────────────────
async function reload() {
  [entries, queued, collections] = await Promise.all([listLibrary(), listQueue(), listCollections()]);
  render();
  if (typeof paintStorage === 'function') await paintStorage();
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
  return [
    ...entries.map(e => ({ ...e, summarized: true, when: e.savedAt })),
    ...queued.filter(e => !summarizedIds.has(e.videoId))
             .map(e => ({ ...e, summarized: false, when: e.addedAt })),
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
  $('search-row').hidden = items.length <= 6;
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

  const box = el('button', 'row-check');
  box.type = 'button';
  box.setAttribute('aria-label', 'Select');
  box.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (selected.has(entry.videoId)) selected.delete(entry.videoId);
    else selected.add(entry.videoId);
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
  meta.appendChild(el('span', 'mono', relativeTime(summarized ? entry.savedAt : entry.addedAt)));
  main.appendChild(meta);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const bits = [];
  if (entry.summary) bits.push('Summary');
  if (entry.chapters?.length) bits.push(plural(entry.chapters.length, 'chapter'));
  if (entry.clips?.length) bits.push(plural(entry.clips.length, 'clip'));
  main.appendChild(el('p', 'row-pts', bits.length ? bits.join(' · ') : 'Not summarized yet'));

  li.append(box, thumb, main, del);

  const open = () => {
    if (summarized) return openDetail(entry);
    const url = safeWatchUrl(entry);
    if (url) chrome.tabs.create({ url });
  };
  li.addEventListener('click', (ev) => { if (!ev.target.closest('.row-del, .row-check')) open(); });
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
    bar.appendChild(chip(c.name, activeCollection === c.id, () => {
      activeCollection = activeCollection === c.id ? null : c.id;
      render();
    }));
  }
  bar.appendChild(chip('+ New', false, (ev) => inlineNew(ev.currentTarget), 'is-add'));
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
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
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
  sum.disabled = pending === 0;
  sum.textContent = pending ? `Summarize ${pending}` : 'All summarized';

  const comb = $('act-combine');
  comb.disabled = done < 2;
  comb.textContent = done >= 2 ? `Combine ${done}` : 'Combine into one';

  $('select-note').textContent =
    done < 2 && pending ? 'Summarize at least two to combine them.'
    : pending ? `${pending} not summarized yet — each uses one summary.` : '';
}

async function summarizeSelected() {
  const picked = selectedEntries().filter(e => !e.summarized);
  if (!picked.length) return;
  const btn = $('act-summarize');
  btn.disabled = true;
  let n = 0;
  for (const e of picked) {
    btn.textContent = `Summarizing ${++n}/${picked.length}…`;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'SUMMARIZE_WITH_URL', videoId: e.videoId });
      if (res?.summary) {
        await saveToLibrary({ ...e, summary: res.summary });
        await removeFromQueue(e.videoId);
      }
    } catch { /* one failure should not abort the batch */ }
  }
  await reload();
}

async function combineSelected() {
  const picked = selectedEntries().filter(e => e.summarized);
  if (picked.length < 2) return;
  synthesis = null;
  $('synth-body').hidden = true;
  $('synth-error').hidden = true;
  $('synth-loading').hidden = false;
  setView('synthesis');
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'SYNTHESIZE',
      entries: picked.map(e => ({ title: e.title, channel: e.channel, summary: e.summary })),
    });
    if (res?.error) throw new Error(res.error);
    synthesis = { data: res.synthesis, sources: picked };
    renderSynthesis();
  } catch (err) {
    $('synth-loading').hidden = true;
    $('synth-error-msg').textContent = err?.message || 'Something went wrong.';
    $('synth-error').hidden = false;
  }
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
  $('detail-no-summary').hidden = Boolean(entry.summary);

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
  if (base) chrome.tabs.create({ url: `${base}&t=${Math.max(0, Math.round(sec))}s` });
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

const slug = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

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
  const L = ['THE PICTURE', data.overview, ''];
  if (data.themes?.length) { L.push('RECURRING THEMES'); data.themes.forEach((t, i) => L.push(`${i + 1}. ${t.title} — ${t.detail}`)); L.push(''); }
  if (data.conflicts?.length) { L.push('WHERE SOURCES DISAGREE'); data.conflicts.forEach(c => L.push(`• ${c.topic}: ${c.detail}`)); L.push(''); }
  if (data.gaps?.length) { L.push('STILL MISSING'); data.gaps.forEach(g => L.push(`• ${g}`)); L.push(''); }
  L.push('SOURCES');
  sources.forEach((s, i) => L.push(`[${i + 1}] ${s.title}`));
  return L.join('\n');
}

// ── Plan ─────────────────────────────────────────────────────────────────────
function paintPlan() {
  $('app').classList.toggle('is-pro', isPro);
  $('pro-badge').hidden = !isPro;
  $('footer-free').hidden = isPro;
  $('footer-pro').hidden = !isPro;

  $('plan-name').textContent = isPro ? 'Pro' : 'Free';
  $('plan-sub').textContent = isPro ? 'Unlimited' : `${remaining} of ${FREE_PER_MONTH} left this month`;
  $('plan-upgrade').hidden = isPro;
  $('plan-meter').style.width = isPro ? '100%' : `${Math.round((remaining / FREE_PER_MONTH) * 100)}%`;
}

const upgrade = () => { try { chrome.runtime.sendMessage({ type: 'OPEN_UPGRADE_PAGE' }); } catch { /* no-op */ } };

// ── Markdown folder ──────────────────────────────────────────────────────────
let vaultHandle = null;

async function paintStorage() {
  const { bytes, pressure } = await vault.storageUsed();
  const pct = Math.min(100, Math.round(pressure * 100));
  $('storage-label').textContent = `${vault.formatBytes(bytes)} stored in Chrome`;
  const bar = $('storage-meter');
  bar.style.width = `${Math.max(2, pct)}%`;
  bar.style.background = pct >= 85 ? 'var(--yts-danger)' : pct >= 60 ? 'var(--yts-gold-400)' : 'var(--yts-em-400)';

  // Storage is uncapped, so this only matters once it is big enough to slow
  // the profile down — and then the folder is the honest remedy.
  if (pct >= 60 && !vaultHandle) {
    paintVault('Getting large. A Markdown folder keeps these outside Chrome.');
  }
}

async function paintNudge() {
  const show = vault.isSupported() && await vault.shouldNudge(entries.length, Boolean(vaultHandle));
  $('vault-nudge').hidden = !show;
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
  if (!vault.isSupported()) return paintVault();
  vaultHandle = await vault.getFolder().catch(() => null);
  paintVault(vaultHandle ? '' : 'No folder connected.');

  // Silent catch-up on open. Without permission we say so rather than failing
  // quietly, because the user's files would otherwise drift out of date unseen.
  if (vaultHandle) {
    if (await vault.folderReady(vaultHandle)) await syncVault(true);
    else paintVault('Chrome needs permission again — press Export all.');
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
    return paintVault('Permission denied — cannot write to that folder.');
  }
  if (!silent) paintVault('Writing…');

  const { written, failed } = await vault.syncAll(vaultHandle, entries);
  paintVault(
    written === 0 && failed === 0 ? 'Nothing to export yet.'
    : failed ? `${written} written, ${failed} failed.`
    : `${written} file${written === 1 ? '' : 's'} up to date in ${vaultHandle.name}.`
  );
}

async function forgetVault() {
  await vault.forgetFolder();
  vaultHandle = null;
  paintVault('Folder disconnected. Your files are untouched.');
}

// ── Wiring ───────────────────────────────────────────────────────────────────
function wire() {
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
  $('detail-txt').addEventListener('click', () => currentEntry && download(`${slug(currentEntry.title)}.txt`, formatText(currentEntry), 'text/plain'));
  $('detail-md').addEventListener('click', () => currentEntry && download(`${slug(currentEntry.title)}.md`, formatMarkdown(currentEntry), 'text/markdown'));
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

  for (const id of ['plan-upgrade', 'upgrade-btn', 'manage-btn']) {
    $(id)?.addEventListener('click', upgrade);
  }
}

async function init() {
  wire();
  setView('library');

  const [pro, usage] = await Promise.all([
    getProStatus(),
    chrome.runtime.sendMessage({ type: 'GET_USAGE' }).catch(() => null),
  ]);
  isPro = Boolean(pro?.isPro);
  if (typeof usage?.remaining === 'number') remaining = usage.remaining;

  paintPlan();
  await reload();
  await initVault();
  await paintStorage();
  await paintNudge();
}

init();
