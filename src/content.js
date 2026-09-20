import { saveToLibrary, getFromLibrary, updateLibraryEntry } from './lib/library.js';
import { addToQueue, isQueued, removeFromQueue } from './lib/collections.js';

const SIDEBAR_ID = 'yt-summarizer-sidebar';

function getVideoId() {
  return new URLSearchParams(location.search).get('v');
}

function getVideoMeta() {
  const videoId = getVideoId();
  const title =
    document.querySelector('h1.ytd-watch-metadata yt-formatted-string')?.textContent?.trim() ||
    document.title.replace(/ - YouTube$/, '').trim();
  const channel =
    document.querySelector('#owner #channel-name a')?.textContent?.trim() ||
    document.querySelector('ytd-channel-name a')?.textContent?.trim() ||
    '';
  return {
    videoId,
    title,
    channel,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
    url: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

function injectSidebar() {
  if (document.getElementById(SIDEBAR_ID)) return;

  const sidebar = document.createElement('div');
  sidebar.id = SIDEBAR_ID;
  sidebar.innerHTML = `
    <header id="yt-sum-header">
      <div id="yt-sum-brand">
        <svg class="yt-sum-logo" width="20" height="20" viewBox="0 0 32 32" fill="none" aria-hidden="true">
          <rect class="mk-body" x="4" y="13.5" width="24" height="14" rx="2.6"/>
          <path class="mk-play" d="M13.6 17.4v6.2l5.4-3.1z"/>
          <g transform="rotate(-13 4.6 12.6)">
            <rect class="mk-bar" x="4" y="5.6" width="24" height="6.6" rx="1.8"/>
            <path class="mk-stripe" d="M8.4 5.6h3.1l-2.3 6.6H6.1zM15.2 5.6h3.1L16 12.2h-3.1zM22 5.6h3.1l-2.3 6.6h-3.1z"/>
          </g>
        </svg>
        <span id="yt-sum-title">Roughcut</span>
      </div>
      <div id="yt-sum-header-right">
        <button id="yt-sum-close" aria-label="Close">
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
            <path d="M10.5 3.5L3.5 10.5M3.5 3.5l7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          </svg>
        </button>
      </div>
    </header>

    <div id="yt-sum-body">
      <!-- Idle -->
      <section id="yt-sum-idle" class="yt-sum-view">
        <div class="yt-sum-hero">
          <p class="yt-sum-hero-sub">Key points, chapters, and clip-worthy moments from this video.</p>
        </div>
        <button id="yt-sum-btn" class="yt-sum-primary">Generate summary</button>
        <button id="yt-sum-find-clips" class="yt-sum-secondary yt-sum-save">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2.5 4.2h11v7.6h-11z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
            <path d="M6.4 6.6v2.8l2.6-1.4z" fill="currentColor"/>
          </svg>
          <span>Find clips for shorts</span>
        </button>
        <button id="yt-sum-save" class="yt-sum-secondary yt-sum-save">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M4 2.5h8a.5.5 0 0 1 .5.5v10.2L8 10.8l-4.5 2.4V3a.5.5 0 0 1 .5-.5z"
                  stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
          </svg>
          <span id="yt-sum-save-label">Save for later</span>
        </button>
        <p id="yt-sum-usage" class="yt-sum-foot-note"></p>
      </section>

      <!-- Loading -->
      <section id="yt-sum-loading" class="yt-sum-view" hidden>
        <div class="yt-sum-skeleton">
          <div class="yt-sum-sk-label"></div>
          <div class="yt-sum-sk-card"></div>
          <div class="yt-sum-sk-card"></div>
          <div class="yt-sum-sk-card short"></div>
          <div class="yt-sum-sk-label wide"></div>
          <div class="yt-sum-sk-line"></div>
          <div class="yt-sum-sk-line"></div>
          <div class="yt-sum-sk-line short"></div>
        </div>
        <p id="yt-sum-loading-text" class="yt-sum-loading-text">
          <span class="yt-sum-pulse"></span>
          <span id="yt-sum-loading-label">Analyzing</span>
        </p>
      </section>

      <!-- Result -->
      <section id="yt-sum-result" class="yt-sum-view" hidden>
        <nav id="yt-sum-tabs">
          <button class="yt-sum-tab is-active" data-tab="summary">Summary</button>
          <button class="yt-sum-tab" data-tab="chapters">Chapters</button>
          <button class="yt-sum-tab" data-tab="clips">Clips</button>
        </nav>

        <div id="yt-sum-panel-summary" class="yt-sum-panel">
        <div id="yt-sum-summary-empty" class="yt-sum-panel-cta" hidden>
          <p class="yt-sum-panel-cta-text">No summary generated for this video yet.</p>
          <button id="yt-sum-summary-from-tab" class="yt-sum-secondary">Generate summary</button>
        </div>
        <div class="yt-sum-block">
          <p class="yt-sum-label">Key takeaways</p>
          <ol id="yt-sum-takeaways-list"></ol>
        </div>
        <div class="yt-sum-block">
          <p class="yt-sum-label">Summary</p>
          <p id="yt-sum-full-text"></p>
        </div>
        </div>

        <div id="yt-sum-panel-chapters" class="yt-sum-panel" hidden>
          <div id="yt-sum-chapters-idle" class="yt-sum-panel-cta">
            <p class="yt-sum-panel-cta-text">Break this video into chapters with timestamps you can jump to.</p>
            <button id="yt-sum-chapters-btn" class="yt-sum-secondary">Find chapters</button>
          </div>
          <div id="yt-sum-chapters-loading" class="yt-sum-panel-loading" hidden>
            <span class="yt-sum-pulse"></span><span>Mapping chapters</span>
          </div>
          <ol id="yt-sum-chapters-list" hidden></ol>
          <p id="yt-sum-chapters-error" class="yt-sum-panel-error" hidden></p>
        </div>

        <div id="yt-sum-panel-clips" class="yt-sum-panel" hidden>
          <div id="yt-sum-clips-idle" class="yt-sum-panel-cta">
            <p class="yt-sum-panel-cta-text">Find the moments that work as standalone shorts, with a hook written for each.</p>
            <p id="yt-sum-clips-hotspot-note" class="yt-sum-panel-cta-note" hidden></p>
            <button id="yt-sum-clips-btn" class="yt-sum-secondary">Find clips</button>
          </div>
          <div id="yt-sum-clips-loading" class="yt-sum-panel-loading" hidden>
            <span class="yt-sum-pulse"></span><span>Finding clips</span>
          </div>
          <ol id="yt-sum-clips-list" hidden></ol>
          <p id="yt-sum-clips-error" class="yt-sum-panel-error" hidden></p>
        </div>
        <div class="yt-sum-saved-note">
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
            <path d="M2 7.5l3.2 3.2L12 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          Saved to your library
        </div>
      </section>

      <!-- Error -->
      <section id="yt-sum-error" class="yt-sum-view" hidden>
        <div class="yt-sum-state">
          <div class="yt-sum-state-icon error">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
              <path d="M12 8v5M12 16.5v.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6"/>
            </svg>
          </div>
          <p class="yt-sum-state-title">Couldn't generate summary</p>
          <p id="yt-sum-error-msg" class="yt-sum-state-sub"></p>
          <button id="yt-sum-retry" class="yt-sum-secondary">Try again</button>
        </div>
      </section>

      <!-- Limit reached -->
      <section id="yt-sum-upgrade" class="yt-sum-view" hidden>
        <div class="yt-sum-state">
          <div class="yt-sum-state-icon pro">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
              <path d="M4 7l4 3 4-6 4 6 4-3-2 11H6L4 7z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
            </svg>
          </div>
          <p class="yt-sum-state-title">Monthly limit reached</p>
          <p id="yt-sum-upgrade-msg" class="yt-sum-state-sub"></p>
          <button id="yt-sum-upgrade-btn" class="yt-sum-primary">Upgrade to Pro — $4/mo</button>
        </div>
      </section>

    </div>

    <!-- Footer actions -->
    <footer id="yt-sum-footer" hidden>
      <p class="yt-sum-label">Ask follow-ups in</p>
      <div id="yt-sum-open-in-btns">
        <button class="yt-sum-open-btn" data-ai="claude">Claude</button>
        <button class="yt-sum-open-btn" data-ai="gemini">Gemini</button>
        <button class="yt-sum-open-btn" data-ai="chatgpt">ChatGPT</button>
      </div>
      <div id="yt-sum-actions">
        <button id="yt-sum-copy" class="yt-sum-ghost">Copy</button>
        <button id="yt-sum-export-txt" class="yt-sum-ghost">.txt</button>
        <button id="yt-sum-export-md" class="yt-sum-ghost">.md</button>
        <button id="yt-sum-again" class="yt-sum-ghost" title="Regenerate">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
            <path d="M20 11a8 8 0 10-2.3 5.7M20 5v6h-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </div>
    </footer>
  `;
  mount(sidebar);
  injectReopenButton(sidebar);
  attachEvents(sidebar);
  updateUsageDisplay();
  restoreFromLibrary();
}

// Prefer YouTube's own right-hand column so the panel flows with the page
// instead of covering it. That column is absent on some layouts (theater mode,
// narrow windows), so fall back to a floating panel.
function mount(sidebar) {
  const column = document.querySelector('#secondary-inner') || document.querySelector('#secondary');
  const inline = Boolean(column);
  if (inline) {
    sidebar.classList.add('yt-sum-inline');
    column.insertBefore(sidebar, column.firstChild);
  } else {
    sidebar.classList.remove('yt-sum-inline', 'yt-sum-collapsed');
    document.body.appendChild(sidebar);
  }
  // The edge tab exists only for the floating layout; inline collapses in place.
  const tab = document.getElementById('yt-sum-reopen');
  if (tab) tab.classList.toggle('yt-sum-reopen-hidden', inline || !sidebar.classList.contains('yt-sum-hidden'));
}

// Other extensions mount into this same column and can land above us. Reclaim
// the top slot ONCE after the page settles — never on a loop, because two
// extensions both re-asserting would thrash the layout indefinitely.
let reclaimed = false;
function reclaimTopSlot() {
  if (reclaimed) return;
  reclaimed = true;
  setTimeout(() => {
    const sidebar = document.getElementById(SIDEBAR_ID);
    const column = sidebar && sidebar.parentElement;
    if (!column || !sidebar.classList.contains('yt-sum-inline')) return;
    if (column.firstElementChild !== sidebar) column.insertBefore(sidebar, column.firstChild);
  }, 1500);
}

// YouTube rebuilds the secondary column across SPA navigations, which detaches
// the panel. Re-home it when that happens rather than rebuilding from scratch.
function remountIfDetached() {
  const sidebar = document.getElementById(SIDEBAR_ID);
  if (!sidebar) return;
  const column = document.querySelector('#secondary-inner') || document.querySelector('#secondary');
  if (column && sidebar.parentElement !== column) mount(sidebar);
}

function injectReopenButton(sidebar) {
  if (document.getElementById('yt-sum-reopen')) return;
  const btn = document.createElement('button');
  btn.id = 'yt-sum-reopen';
  btn.title = 'Open summary';
  btn.innerHTML = `
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <path d="M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7L12 3z" fill="currentColor"/>
    </svg>`;
  btn.classList.add('yt-sum-reopen-hidden');
  btn.addEventListener('click', () => {
    sidebar.classList.remove('yt-sum-hidden');
    btn.classList.add('yt-sum-reopen-hidden');
  });
  document.body.appendChild(btn);
}

function attachEvents(sidebar) {
  sidebar.querySelector('#yt-sum-close').addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (sidebar.classList.contains('yt-sum-inline')) {
      sidebar.classList.toggle('yt-sum-collapsed');
      return;
    }
    sidebar.classList.add('yt-sum-hidden');
    document.getElementById('yt-sum-reopen')?.classList.remove('yt-sum-reopen-hidden');
  });

  // The whole collapsed header is the hit target — a 14px icon is a poor one.
  sidebar.querySelector('#yt-sum-header').addEventListener('click', () => {
    if (sidebar.classList.contains('yt-sum-collapsed')) {
      sidebar.classList.remove('yt-sum-collapsed');
    }
  });
  sidebar.querySelector('#yt-sum-btn').addEventListener('click', startSummarize);
  sidebar.querySelector('#yt-sum-save').addEventListener('click', toggleSaveForLater);
  sidebar.querySelector('#yt-sum-find-clips').addEventListener('click', openClipsDirect);
  sidebar.querySelector('#yt-sum-summary-from-tab').addEventListener('click', () => startSummarize());
  sidebar.querySelector('#yt-sum-again').addEventListener('click', () => startSummarize(true));
  sidebar.querySelector('#yt-sum-retry').addEventListener('click', () => startSummarize(true));
  sidebar.querySelector('#yt-sum-copy').addEventListener('click', copySummary);
  sidebar.querySelector('#yt-sum-export-txt').addEventListener('click', () => exportSummary('txt'));
  sidebar.querySelector('#yt-sum-export-md').addEventListener('click', () => exportSummary('md'));
  sidebar.querySelectorAll('.yt-sum-tab').forEach(tab => {
    tab.addEventListener('click', () => selectTab(tab.dataset.tab));
  });
  sidebar.querySelector('#yt-sum-chapters-btn').addEventListener('click', loadChapters);
  sidebar.querySelector('#yt-sum-clips-btn').addEventListener('click', loadClips);
  sidebar.querySelectorAll('.yt-sum-open-btn').forEach(btn => {
    btn.addEventListener('click', () => openInAI(btn.dataset.ai));
  });
  sidebar.querySelector('#yt-sum-upgrade-btn').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_UPGRADE_PAGE' });
  });
}

async function restoreFromLibrary() {
  const videoId = getVideoId();
  if (!videoId) return;
  try {
    const saved = await getFromLibrary(videoId);
    if (!saved) return;
    if (saved.summary) {
      lastSummary = saved.summary;
      showResult(saved.summary);
    }
    if (saved.chapters?.length) { renderChapters(saved.chapters); }
    if (saved.clips?.length) { renderClips(saved.clips); }
    if (!saved.summary && (saved.chapters?.length || saved.clips?.length)) {
      showState('result');
      paintSummaryPanel();
      selectTab(saved.chapters?.length ? 'chapters' : 'clips');
    }
  } catch { /* ignore */ }
}

async function updateUsageDisplay() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_USAGE' });
    const el = document.getElementById('yt-sum-usage');
    if (!el) return;

    // Nothing to say when the user is on their own key or on Pro — the count
    // only matters while a free allowance is being spent down.
    if (response?.isPro || response?.remaining == null) {
      el.textContent = '';
    } else {
      el.textContent = `${response.remaining} of 5 free summaries left`;
    }
  } catch { /* background not ready */ }
}

async function startSummarize(force = false) {
  if (busy.summary) return;
  const meta = getVideoMeta();
  if (!meta.videoId) return showError('Could not detect the video.');

  setText('yt-sum-loading-label', 'Reading the video');
  showState('loading');
  setBusy('summary', true);

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'SUMMARIZE_WITH_URL',
      videoId: meta.videoId,
      videoUrl: meta.url,
      force,
    });

    if (response?.error) {
      if (response.error === 'LIMIT_REACHED') return showState('upgrade');
      if (response.error === 'LIMIT_REACHED') {
        setText('yt-sum-upgrade-msg', "You've used all 5 free summaries this month.");
        return showState('upgrade');
      }
      return showError(response.error);
    }

    if (getVideoId() !== meta.videoId) return;   // user navigated away mid-request
    lastSummary = response.summary;
    showResult(response.summary);
    await saveToLibrary({ ...meta, summary: response.summary, model: response.model });
    updateUsageDisplay();
  } catch (err) {
    showError(err?.message || 'Something went wrong. Please try again.');
  } finally {
    setBusy('summary', false);
  }
}

function setBusy(kind, value) {
  busy[kind] = value;
  const ids = {
    summary: ['yt-sum-btn', 'yt-sum-again', 'yt-sum-retry'],
    chapters: ['yt-sum-chapters-btn'],
    clips: ['yt-sum-clips-btn'],
  }[kind] || [];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.disabled = value;
  }
}

// Users should never see a raw error code.
const ERROR_TEXT = {
  LIMIT_REACHED: "You've used all 5 free summaries this month.",
  UPSTREAM_FAILED: 'The AI service did not respond. Try again in a moment.',
  TRUNCATED_RESPONSE: 'The answer was cut off before it finished. This usually means the video is unusually long or dense — try again, or use Chapters instead.',
  BAD_SHAPE: 'The AI returned something unreadable. Try again.',
  BAD_JSON: 'The AI returned something unreadable. Try again.',
  IN_PROGRESS: 'Someone else is summarizing this video right now. Try again shortly.',
  CAPACITY: 'Service is at capacity right now. Try again shortly.',
  INVALID_RESPONSE_SHAPE: 'The AI returned something unreadable. Try again.',
  NEED_TWO_VIDEOS: 'Pick at least two summarized videos to combine.',
  EMPTY_RESPONSE: 'The AI returned nothing. Try again.',
};

function humanError(err) {
  const raw = typeof err === 'string' ? err : err?.message || '';
  if (ERROR_TEXT[raw]) return ERROR_TEXT[raw];
  if (/^[A-Z_]+$/.test(raw)) return 'Something went wrong. Please try again.';
  return raw || 'Something went wrong. Please try again.';
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function showState(state) {
  ['idle', 'loading', 'result', 'error', 'upgrade'].forEach(s => {
    const el = document.getElementById(`yt-sum-${s}`);
    if (el) el.hidden = s !== state;
  });
  const footer = document.getElementById('yt-sum-footer');
  if (footer) footer.hidden = state !== 'result' || !lastSummary;
}

function showError(msg) {
  setText('yt-sum-error-msg', humanError(msg));
  showState('error');
}

function showResult(summary) {
  const list = document.getElementById('yt-sum-takeaways-list');
  list.textContent = '';
  summary.takeaways.forEach((t, i) => {
    const li = document.createElement('li');
    const num = document.createElement('span');
    num.className = 'yt-sum-num';
    num.textContent = String(i + 1);
    const txt = document.createElement('span');
    txt.textContent = t;
    li.append(num, txt);
    list.appendChild(li);
  });
  setText('yt-sum-full-text', summary.fullSummary);
  showState('result');
  paintSummaryPanel();
  selectTab('summary');
}

let lastSummary = null;
let busy = { summary: false, chapters: false, clips: false };

function copySummary() {
  if (!lastSummary) return;
  navigator.clipboard.writeText(formatSummaryText(lastSummary));
  flash('yt-sum-copy', 'Copied');
}

function flash(id, text) {
  const btn = document.getElementById(id);
  if (!btn) return;
  const original = btn.textContent;
  btn.textContent = text;
  btn.classList.add('yt-sum-flash');
  setTimeout(() => {
    btn.textContent = original;
    btn.classList.remove('yt-sum-flash');
  }, 1600);
}

function exportSummary(format) {
  if (!lastSummary) return;
  const meta = getVideoMeta();
  const content = format === 'md'
    ? formatSummaryMd(lastSummary, meta)
    : formatSummaryText(lastSummary, meta);
  const mime = format === 'md' ? 'text/markdown' : 'text/plain';
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${slug(meta.title) || meta.videoId}.${format}`;
  a.click();
  URL.revokeObjectURL(url);
}

function slug(s) {
  return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
}

function openInAI(ai) {
  if (!lastSummary) return;
  const meta = getVideoMeta();
  const message = `I just watched this YouTube video: ${meta.title}\n${meta.url}\n\nHere's the summary:\n\nKey takeaways:\n${lastSummary.takeaways.map(t => `• ${t}`).join('\n')}\n\nSummary:\n${lastSummary.fullSummary}\n\nCan you help me explore this further?`;
  const q = encodeURIComponent(message);
  const urls = {
    claude: `https://claude.ai/new?q=${q}`,
    gemini: `https://gemini.google.com/app?q=${q}`,
    chatgpt: `https://chatgpt.com/?q=${q}`,
  };
  window.open(urls[ai], '_blank', 'noopener');
}

function formatSummaryText(s, meta) {
  const head = meta ? `${meta.title}\n${meta.url}\n\n` : '';
  return `${head}KEY TAKEAWAYS\n${s.takeaways.map(t => `• ${t}`).join('\n')}\n\nSUMMARY\n${s.fullSummary}`;
}

function formatSummaryMd(s, meta) {
  return `# ${meta.title}\n\n${meta.channel ? `**${meta.channel}**  \n` : ''}[Watch on YouTube](${meta.url})\n\n## Key takeaways\n\n${s.takeaways.map(t => `- ${t}`).join('\n')}\n\n## Summary\n\n${s.fullSummary}\n`;
}

async function refreshSaveState() {
  const videoId = getVideoId();
  const btn = document.getElementById('yt-sum-save');
  if (!videoId || !btn) return;
  const queued = await isQueued(videoId);
  btn.classList.toggle('is-saved', queued);
  setText('yt-sum-save-label', queued ? 'Saved for later' : 'Save for later');
}

// Queues the URL only — no AI call, so it costs the user nothing from their quota.
async function toggleSaveForLater() {
  const meta = getVideoMeta();
  if (!meta.videoId) return;
  if (await isQueued(meta.videoId)) {
    await removeFromQueue(meta.videoId);
  } else {
    await addToQueue(meta);
  }
  refreshSaveState();
}

// Clips do not depend on a summary, so this is a first-class entry point rather
// than something buried behind generating one.
function openClipsDirect() {
  showState('result');
  paintSummaryPanel();
  selectTab('clips');
  loadClips();
}

function paintSummaryPanel() {
  const empty = !lastSummary;
  const emptyEl = document.getElementById('yt-sum-summary-empty');
  if (emptyEl) emptyEl.hidden = !empty;
  for (const id of ['yt-sum-takeaways-list', 'yt-sum-full-text']) {
    const node = document.getElementById(id);
    if (node) node.hidden = empty;
  }
  for (const label of document.querySelectorAll('#yt-sum-panel-summary .yt-sum-label')) {
    label.hidden = empty;
  }
  const saved = document.querySelector('.yt-sum-saved-note');
  if (saved) saved.hidden = empty;
}

function selectTab(name) {
  document.querySelectorAll('.yt-sum-tab').forEach(t => {
    t.classList.toggle('is-active', t.dataset.tab === name);
  });
  document.querySelectorAll('.yt-sum-panel').forEach(p => {
    p.hidden = p.id !== `yt-sum-panel-${name}`;
  });
}

function setAnalysisState(kind, state) {
  const map = { idle: `yt-sum-${kind}-idle`, loading: `yt-sum-${kind}-loading`, list: `yt-sum-${kind}-list`, error: `yt-sum-${kind}-error` };
  for (const [key, id] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (el) el.hidden = key !== state;
  }
}

function seekTo(sec) {
  const video = document.querySelector('video');
  if (video) {
    video.currentTime = sec;
    video.play?.();
  }
}

function fmtTime(sec) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

async function loadChapters() {
  if (busy.chapters) return;
  const videoId = getVideoId();
  if (!videoId) return;
  setBusy('chapters', true);
  setAnalysisState('chapters', 'loading');
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'GET_CHAPTERS',
      videoId,
      videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
    });
    if (res?.error) throw new Error(res.error);
    renderChapters(res.chapters || []);
    if (res.chapters?.length) await updateLibraryEntry(getVideoMeta(), { chapters: res.chapters });
  } catch (err) {
    setText('yt-sum-chapters-error', humanError(err));
    setAnalysisState('chapters', 'error');
  } finally {
    setBusy('chapters', false);
  }
}

function renderChapters(chapters) {
  const list = document.getElementById('yt-sum-chapters-list');
  list.textContent = '';
  if (!chapters.length) {
    setText('yt-sum-chapters-error', 'No chapters found for this video.');
    return setAnalysisState('chapters', 'error');
  }
  for (const c of chapters) {
    const li = document.createElement('li');
    li.className = 'yt-sum-chapter';

    const jump = document.createElement('button');
    jump.className = 'yt-sum-ts';
    jump.textContent = fmtTime(c.startSec);
    jump.addEventListener('click', () => seekTo(c.startSec));

    const body = document.createElement('div');
    const title = document.createElement('p');
    title.className = 'yt-sum-chapter-title';
    title.textContent = c.title;
    const detail = document.createElement('p');
    detail.className = 'yt-sum-chapter-detail';
    detail.textContent = c.detail;
    body.append(title, detail);

    li.append(jump, body);
    list.appendChild(li);
  }
  setAnalysisState('chapters', 'list');
}

async function loadClips() {
  if (busy.clips) return;
  const videoId = getVideoId();
  if (!videoId) return;
  setBusy('clips', true);
  setAnalysisState('clips', 'loading');
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'GET_CLIPS',
      videoId,
      videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
      hotspots: await collectHotspots(),
    });
    if (res?.error) throw new Error(res.error);
    renderClips(res.clips || []);
    if (res.clips?.length) await updateLibraryEntry(getVideoMeta(), { clips: res.clips });
  } catch (err) {
    setText('yt-sum-clips-error', humanError(err));
    setAnalysisState('clips', 'error');
  } finally {
    setBusy('clips', false);
  }
}

async function collectHotspots() {
  try {
    const { getHeatmap, findPeaks } = await import('./lib/heatmap.js');
    const heatmap = await getHeatmap();
    return heatmap ? findPeaks(heatmap, 5) : [];
  } catch {
    return [];
  }
}

function renderClips(clips) {
  const list = document.getElementById('yt-sum-clips-list');
  list.textContent = '';
  if (!clips.length) {
    setText('yt-sum-clips-error', 'Nothing in this video clears the bar as a standalone clip. That is usually a sign the ideas depend on earlier context.');
    return setAnalysisState('clips', 'error');
  }
  for (const c of clips) {
    const li = document.createElement('li');
    li.className = 'yt-sum-clip';

    const head = document.createElement('div');
    head.className = 'yt-sum-clip-head';
    const range = document.createElement('button');
    range.className = 'yt-sum-ts';
    range.textContent = `${fmtTime(c.startSec)} – ${fmtTime(c.endSec)}`;
    range.addEventListener('click', () => seekTo(c.startSec));
    head.appendChild(range);
    if (c.replayBacked) {
      const flag = document.createElement('span');
      flag.className = 'yt-sum-clip-replay';
      flag.textContent = 'Most replayed';
      flag.title = 'This moment overlaps a section viewers rewatch most';
      head.appendChild(flag);
    }
    const score = document.createElement('span');
    score.className = 'yt-sum-clip-score';
    score.textContent = `${Math.round(c.score)}`;
    head.appendChild(score);

    const hook = document.createElement('p');
    hook.className = 'yt-sum-clip-hook';
    hook.textContent = c.hook;

    const why = document.createElement('p');
    why.className = 'yt-sum-clip-why';
    why.textContent = c.why;

    const caption = document.createElement('p');
    caption.className = 'yt-sum-clip-caption';
    caption.textContent = c.caption;

    const copy = document.createElement('button');
    copy.className = 'yt-sum-ghost yt-sum-clip-copy';
    copy.textContent = 'Copy clip brief';
    copy.addEventListener('click', () => {
      navigator.clipboard.writeText(
        `${fmtTime(c.startSec)} – ${fmtTime(c.endSec)}\n\nHook: ${c.hook}\n\nCaption: ${c.caption}\n\nWhy: ${c.why}`
      );
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy clip brief'; }, 1600);
    });

    li.append(head, hook, why, caption, copy);
    list.appendChild(li);
  }
  setAnalysisState('clips', 'list');
}

function resetAnalysisPanels() {
  setAnalysisState('chapters', 'idle');
  setAnalysisState('clips', 'idle');
  const note = document.getElementById('yt-sum-clips-hotspot-note');
  if (note) note.hidden = true;
  collectHotspots().then(peaks => {
    if (!note || !peaks.length) return;
    note.textContent = `${peaks.length} most-replayed moment${peaks.length > 1 ? 's' : ''} detected on this video.`;
    note.hidden = false;
  });
}

function init() {
  if (!getVideoId()) return;
  injectSidebar();
  resetAnalysisPanels();
  refreshSaveState();
  reclaimTopSlot();
}

// The column can appear after our first injection attempt on a cold load.
// YouTube mutates its DOM constantly, so this is debounced and stops watching
// once the panel is homed — an unthrottled subtree observer here is a real
// performance drag on the watch page.
let remountTimer = null;
const columnWatcher = new MutationObserver(() => {
  if (remountTimer) return;
  remountTimer = setTimeout(() => {
    remountTimer = null;
    remountIfDetached();
    const sidebar = document.getElementById(SIDEBAR_ID);
    if (sidebar && sidebar.classList.contains('yt-sum-inline')) columnWatcher.disconnect();
  }, 300);
});
function watchForColumn() {
  if (document.body) columnWatcher.observe(document.body, { childList: true, subtree: true });
}
watchForColumn();

document.addEventListener('yt-navigate-finish', () => {
  lastSummary = null;
  const f = document.getElementById('yt-sum-footer');
  if (f) f.hidden = true;
  const existing = document.getElementById(SIDEBAR_ID);
  if (existing) {
    showState('idle');
    updateUsageDisplay();
    restoreFromLibrary();
    resetAnalysisPanels();
    refreshSaveState();
    remountIfDetached();
    watchForColumn();
    reclaimed = false;
    reclaimTopSlot();
  } else {
    init();
  }
});

init();
