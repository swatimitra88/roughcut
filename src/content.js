import { saveToLibrary, getFromLibrary } from './lib/library.js';
import { addToQueue, isQueued, removeFromQueue } from './lib/collections.js';
import { PLANS, creditsFor, FREE_CREDITS, MAX_VIDEO_SECONDS } from './lib/api.js';
// Only the pure check of the bundled client id. Signing in needs
// chrome.identity, which a content script does not have, so the panel asks the
// background (SIGN_IN) and only waits.
import { signInConfigured } from './lib/auth.js';
import { currentOwner, keyFor, GUEST } from './lib/owner.js';
// Shared with the popup, so a copy or download reads the same from either.
import { fmtTime, coverageText, formatSummaryText, formatChaptersText, formatClipsText } from './lib/format.js';

const SIDEBAR_ID = 'yt-summarizer-sidebar';

// This copy's panel. Kept because a panel YouTube has detached is still alive
// and re-mountable, but can no longer be found by id.
let panelEl = null;

function getVideoId() {
  return new URLSearchParams(location.search).get('v');
}

// /live_chat popouts and /redirect links also carry a v param; only a real
// watch page gets the panel.
function isWatchPage() {
  return location.pathname === '/watch' && Boolean(getVideoId());
}

// Two copies of this script can share a page (see alreadyRunning). Each marks
// what it has hooked with its own token, so a fresh copy re-hooks what an
// orphaned one left behind instead of trusting its mark.
const COPY_TOKEN = Math.random().toString(36).slice(2);

function getVideoMeta() {
  const videoId = getVideoId();
  const title =
    document.querySelector('h1.ytd-watch-metadata yt-formatted-string')?.textContent?.trim() ||
    document.title.replace(/ - YouTube$/, '').replace(/^\(\d+\)\s*/, '').trim();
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

// Building is async (it waits for YouTube's column), so a second caller during
// that wait joins the first build instead of starting another panel.
let building = null;
function ensureSidebar() {
  if (document.getElementById(SIDEBAR_ID)) return Promise.resolve();
  if (!building) building = buildSidebar().finally(() => { building = null; });
  return building;
}

async function buildSidebar() {
  const sidebar = document.createElement('div');
  sidebar.id = SIDEBAR_ID;
  panelEl = sidebar;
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
        <button id="yt-sum-btn" class="yt-sum-primary">Summarize</button>
        <div class="yt-sum-idle-row">
        <button id="yt-sum-find-clips" class="yt-sum-secondary yt-sum-save">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2.5 4.2h11v7.6h-11z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
            <path d="M6.4 6.6v2.8l2.6-1.4z" fill="currentColor"/>
          </svg>
          <span>Find clips</span>
        </button>
        <button id="yt-sum-save" class="yt-sum-secondary yt-sum-save">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M4 2.5h8a.5.5 0 0 1 .5.5v10.2L8 10.8l-4.5 2.4V3a.5.5 0 0 1 .5-.5z"
                  stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
          </svg>
          <span id="yt-sum-save-label">Save for later</span>
        </button>
        </div>
        <p id="yt-sum-idle-note" class="yt-sum-idle-note" aria-live="polite" hidden></p>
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
        <p id="yt-sum-loading-leave" class="yt-sum-loading-note" hidden>You can keep watching or leave; it'll be in your library.</p>
        <p id="yt-sum-loading-note" class="yt-sum-loading-note" hidden></p>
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
          <p class="yt-sum-panel-cta-text">No summary yet.</p>
          <button id="yt-sum-summary-from-tab" class="yt-sum-secondary">Summarize</button>
        </div>
        <p id="yt-sum-coverage" class="yt-sum-coverage" hidden></p>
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
            <p class="yt-sum-panel-cta-text">No chapters yet.</p>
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
            <div class="yt-sum-panel-cta-copy">
              <p class="yt-sum-panel-cta-text">No clips yet.</p>
              <p id="yt-sum-clips-hotspot-note" class="yt-sum-panel-cta-note" hidden></p>
            </div>
            <button id="yt-sum-clips-btn" class="yt-sum-secondary">Find clips</button>
          </div>
          <div id="yt-sum-clips-loading" class="yt-sum-panel-loading" hidden>
            <span class="yt-sum-pulse"></span><span>Finding clips</span>
          </div>
          <ol id="yt-sum-clips-list" hidden></ol>
          <p id="yt-sum-clips-error" class="yt-sum-panel-error" hidden></p>
        </div>
        <div id="yt-sum-nudge" class="yt-sum-nudge" hidden>
          <p id="yt-sum-nudge-text" class="yt-sum-nudge-text"></p>
          <button id="yt-sum-nudge-go" class="yt-sum-secondary" type="button">Get more</button>
        </div>
        <div class="yt-sum-saved-note">
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none">
            <path d="M2 7.5l3.2 3.2L12 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span><button id="yt-sum-open-library" class="yt-sum-link" type="button" title="Open your library in a new tab">Saved to library</button><span id="yt-sum-saved-extra" hidden> · no credits used</span></span>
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
          <p id="yt-sum-error-title" class="yt-sum-state-title">Couldn't summarize</p>
          <p id="yt-sum-error-msg" class="yt-sum-state-sub"></p>
          <button id="yt-sum-retry" class="yt-sum-secondary">Try again</button>
          <button id="yt-sum-error-save" class="yt-sum-secondary yt-sum-save yt-sum-error-save" type="button" hidden>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M4 2.5h8a.5.5 0 0 1 .5.5v10.2L8 10.8l-4.5 2.4V3a.5.5 0 0 1 .5-.5z"
                    stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
            </svg>
            <span id="yt-sum-error-save-label">Save for later</span>
          </button>
          <p id="yt-sum-error-note" class="yt-sum-idle-note" aria-live="polite" hidden></p>
        </div>
      </section>

      <!-- Paywall -->
      <section id="yt-sum-upgrade" class="yt-sum-view" hidden>
        <div class="yt-sum-state">
          <p id="yt-sum-upgrade-title" class="yt-sum-state-title">No videos left</p>
          <p id="yt-sum-upgrade-msg" class="yt-sum-state-sub"></p>
          <p id="yt-sum-plans-who" class="yt-sum-plans-who" hidden><span id="yt-sum-plans-email"></span> · <button id="yt-sum-not-you" class="yt-sum-link" type="button" title="Sign out of Roughcut">Not you?</button></p>
          <div id="yt-sum-confirm" class="yt-sum-confirm" hidden>
            <div class="yt-sum-confirm-row">
              <p class="yt-sum-loading-text"><span class="yt-sum-pulse"></span><span id="yt-sum-confirm-label">Waiting for payment in the Dodo tab</span></p>
              <button id="yt-sum-confirm-again" class="yt-sum-secondary" type="button">Check again</button>
            </div>
            <p class="yt-sum-confirm-late">Paid already? Press Check again. Still nothing? Email support@rough-cut.in with your receipt.</p>
            <button id="yt-sum-confirm-other" class="yt-sum-link yt-sum-confirm-late" type="button">Choose a different plan</button>
          </div>
          <div id="yt-sum-plans" class="yt-sum-plans"></div>
          <p id="yt-sum-pack" class="yt-sum-pack" hidden></p>
          <p id="yt-sum-plans-error" class="yt-sum-plans-error" aria-live="polite" hidden></p>
          <p class="yt-sum-plans-note">Prices include tax · Unused monthly credits don't carry over · Cancel anytime</p>
          <p class="yt-sum-plans-note">1 credit per 30 min of video · Packs last a year</p>
          <p class="yt-sum-plans-note"><a href="https://rough-cut.in/terms" target="_blank" rel="noopener">Terms</a> · <a href="https://rough-cut.in/refunds" target="_blank" rel="noopener">Refunds</a> · Checkout by Dodo Payments</p>
          <div class="yt-sum-plans-foot">
            <button id="yt-sum-plans-back" class="yt-sum-ghost" type="button">Not now</button>
          </div>
        </div>
      </section>

      <!-- Sign in -->
      <section id="yt-sum-signin" class="yt-sum-view" hidden>
        <div class="yt-sum-state">
          <div class="yt-sum-state-icon">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="5.5" r="2.6" stroke="currentColor" stroke-width="1.3"/>
              <path d="M2.8 13.5c.7-2.4 2.8-3.8 5.2-3.8s4.5 1.4 5.2 3.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
            </svg>
          </div>
          <p id="yt-sum-signin-title" class="yt-sum-state-title">Sign in to summarize</p>
          <p id="yt-sum-signin-msg" class="yt-sum-state-sub"></p>
          <p id="yt-sum-signin-wait" class="yt-sum-loading-text" hidden><span class="yt-sum-pulse"></span><span>Waiting for Google</span></p>
          <p id="yt-sum-signin-slow" class="yt-sum-signin-hint" aria-live="polite" hidden>Can't see Google's window? It may be behind this one or on another screen. Close it and press Summarize again.</p>
          <p id="yt-sum-signin-error" class="yt-sum-plans-error" aria-live="polite" hidden></p>
          <p id="yt-sum-signin-admin" class="yt-sum-signin-hint" hidden>Work or school account? Your admin may block new apps. Try a personal Google account.</p>
          <button id="yt-sum-signin-go" class="yt-sum-primary" type="button">Continue with Google</button>
          <p id="yt-sum-signin-privacy" class="yt-sum-plans-note">Roughcut gets only your email address and Google account ID.</p>
          <div class="yt-sum-plans-foot">
            <button id="yt-sum-signin-back" class="yt-sum-ghost" type="button">Not now</button>
          </div>
        </div>
      </section>

    </div>

    <!-- Footer actions -->
    <footer id="yt-sum-footer" hidden>
      <p class="yt-sum-label">Open in</p>
      <div id="yt-sum-open-in-btns">
        <button class="yt-sum-open-btn" data-ai="claude">Claude</button>
        <button class="yt-sum-open-btn" data-ai="gemini">Gemini</button>
        <button class="yt-sum-open-btn" data-ai="chatgpt">ChatGPT</button>
      </div>
      <p id="yt-sum-paste-hint" class="yt-sum-paste-hint" aria-live="polite" hidden></p>
      <div id="yt-sum-actions">
        <button id="yt-sum-copy" class="yt-sum-ghost">Copy</button>
        <button id="yt-sum-download" class="yt-sum-ghost">Download</button>
      </div>
    </footer>
  `;
  attachEvents(sidebar);

  // Nothing is shown until YouTube has drawn its right-hand column. Mounting
  // straight away put a full-size floating panel on screen that then jumped
  // into the column a moment later.
  const column = await waitForColumn(6000);
  // An extension update during the wait orphans this copy; the fresh copy
  // builds its own panel.
  if (!chrome.runtime?.id) return;
  if (!isWatchPage() || document.getElementById(SIDEBAR_ID)) return;
  mount(sidebar, columnUsable(column) ? column : null);
  injectReopenButton(sidebar);
  paintCost();
  restoreFromLibrary();
}

function findColumn() {
  return document.querySelector('#secondary-inner') || document.querySelector('#secondary');
}

// In YouTube's one-column layout (narrow windows) #secondary is still in the
// DOM but display:none, and a panel mounted there is invisible with no reopen
// tab. Only a column that is actually drawn counts.
function columnUsable(column) {
  if (!column) return false;
  return Boolean(document.querySelector('ytd-watch-flexy')?.hasAttribute('is-two-columns_'))
    || column.offsetParent !== null;
}

function waitForColumn(timeoutMs) {
  const now = findColumn();
  if (now) return Promise.resolve(now);
  return new Promise(resolve => {
    const done = (col) => { obs.disconnect(); clearTimeout(timer); resolve(col); };
    const obs = new MutationObserver(() => { const col = findColumn(); if (col) done(col); });
    obs.observe(document.documentElement, { childList: true, subtree: true });
    // Some layouts never draw the column (very narrow windows). Float there.
    const timer = setTimeout(() => done(null), timeoutMs);
  });
}

// Prefer YouTube's own right-hand column so the panel flows with the page
// instead of covering it. That column is absent on some layouts (narrow
// windows), so fall back to a floating panel.
function mount(sidebar, column) {
  const inline = Boolean(column);
  if (inline) {
    // A floating panel closed to its tab would otherwise stay display:none in
    // the column, where there is no tab to bring it back.
    sidebar.classList.remove('yt-sum-hidden');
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
// the panel, and hides it when the window narrows. Re-home the panel when
// either happens rather than rebuilding from scratch.
function remountIfDetached() {
  // An orphaned copy's observers keep firing; the panel is no longer its to move.
  if (!chrome.runtime?.id) {
    columnWatcher.disconnect();
    layoutWatcher.disconnect();
    return;
  }
  // getElementById cannot find a panel YouTube has already removed from the
  // document, which is exactly the case this function is for.
  const sidebar = document.getElementById(SIDEBAR_ID) || panelEl;
  if (!sidebar) return;
  watchLayout();
  const column = findColumn();
  if (columnUsable(column)) {
    if (sidebar.parentElement !== column) mount(sidebar, column);
  } else if (sidebar.classList.contains('yt-sum-inline')) {
    mount(sidebar, null);
  }
}

// The switch between one and two columns shows up only as this attribute
// on ytd-watch-flexy, so the panel follows it between the column and floating.
let layoutTarget = null;
const layoutWatcher = new MutationObserver(() => remountIfDetached());
function watchLayout() {
  const flexy = document.querySelector('ytd-watch-flexy');
  if (!flexy || flexy === layoutTarget) return;
  layoutWatcher.disconnect();
  layoutWatcher.observe(flexy, { attributes: true, attributeFilter: ['is-two-columns_'] });
  layoutTarget = flexy;
}

function injectReopenButton(sidebar) {
  if (document.getElementById('yt-sum-reopen')) return;
  const btn = document.createElement('button');
  btn.id = 'yt-sum-reopen';
  btn.title = 'Open Roughcut';
  btn.innerHTML = `
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <path d="M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7L12 3z" fill="currentColor"/>
    </svg>`;
  btn.classList.add('yt-sum-reopen-hidden');
  btn.addEventListener('click', () => {
    // Looked up rather than captured: the panel this button was created
    // alongside may since have been replaced by a rebuilt one.
    const panel = document.getElementById(SIDEBAR_ID) || panelEl;
    if (!panel) return;
    panel.classList.remove('yt-sum-hidden');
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
  sidebar.querySelector('#yt-sum-btn').addEventListener('click', () => runAnalysis('summary'));
  sidebar.querySelector('#yt-sum-save').addEventListener('click', toggleSaveForLater);
  sidebar.querySelector('#yt-sum-find-clips').addEventListener('click', () => runAnalysis('clips'));
  sidebar.querySelector('#yt-sum-summary-from-tab').addEventListener('click', () => runAnalysis('summary'));
  sidebar.querySelector('#yt-sum-retry').addEventListener('click', () => runAnalysis(lastFocus));
  sidebar.querySelector('#yt-sum-error-save').addEventListener('click', toggleSaveForLater);
  sidebar.querySelector('#yt-sum-copy').addEventListener('click', copyCurrent);
  sidebar.querySelector('#yt-sum-download').addEventListener('click', downloadAll);
  sidebar.querySelector('#yt-sum-open-library').addEventListener('click', openLibrary);
  // The paste hint answers the click that copied; any later click retires it.
  // Capture runs before the button's own handler, which may set it again.
  sidebar.addEventListener('click', () => setPasteHint(''), true);
  sidebar.querySelectorAll('.yt-sum-tab').forEach(tab => {
    tab.addEventListener('click', () => selectTab(tab.dataset.tab));
  });
  sidebar.querySelector('#yt-sum-chapters-btn').addEventListener('click', () => runAnalysis('chapters'));
  sidebar.querySelector('#yt-sum-clips-btn').addEventListener('click', () => runAnalysis('clips'));
  sidebar.querySelectorAll('.yt-sum-open-btn').forEach(btn => {
    btn.addEventListener('click', () => openInAI(btn.dataset.ai));
  });
  sidebar.querySelector('#yt-sum-plans-back').addEventListener('click', () => showState(viewState));
  sidebar.querySelector('#yt-sum-confirm-again').addEventListener('click', () => {
    startConfirming();
    checkPayment();
  });
  sidebar.querySelector('#yt-sum-confirm-other').addEventListener('click', stopConfirming);
  sidebar.querySelector('#yt-sum-not-you').addEventListener('click', signOutHere);
  sidebar.querySelector('#yt-sum-nudge-go').addEventListener('click', () => showPlans());
  // A retry after a cancel or a failure carries on with what was clicked, but
  // only on the video it was clicked on.
  sidebar.querySelector('#yt-sum-signin-go').addEventListener('click', () => {
    const keep = signInResume && signInResume.videoId === getVideoId() ? signInResume : null;
    startSignIn(keep ? keep.focus : null, getVideoId(), { expired: signInExpired, priced: keep ? keep.priced : null });
  });
  // Google's window may still be open and can still finish; the cost line then
  // repaints, but nothing runs that was not asked for again.
  sidebar.querySelector('#yt-sum-signin-back').addEventListener('click', () => {
    signInResume = null;
    showState(viewState);
  });
}

// The account whose saved videos this panel is showing. When it changes, the
// last person's summary leaves the screen and the new one's own copy of this
// video, if it has one, takes its place.
let panelOwner = null;
async function followOwner() {
  const owner = await currentOwner().catch(() => null);
  if (!owner || owner === panelOwner) return;
  const first = panelOwner === null;
  panelOwner = owner;
  // A checkout opened by the last account is not this one's to announce, and
  // a press still waiting for its price is not this one's to carry on.
  if (!first) {
    payment = null;
    dropPricePending();
  }
  if (first || !document.getElementById(SIDEBAR_ID)) return;
  // Every sign-in lands here, from this panel, the popup or another tab.
  if (owner !== GUEST) flashSignedIn();
  const videoId = getVideoId();
  // A run in progress settles this itself when its answer lands.
  if (!videoId || analyzing.has(videoId)) return;
  showOwnersView();
}

// Drops whatever the last account had on this panel and shows this account's
// own state of the video: its saved copy, its "Saved" button, its price.
function showOwnersView() {
  lastSummary = null;
  lastChapters = [];
  lastClips = [];
  lastVideoId = null;
  lastCoverage = null;
  hideNudge();
  clearSavedNote();
  // A sign-in prompt stays: settleSignIn closes it and resumes what was asked.
  if (!signInOpen()) showState('idle');
  resetAnalysisPanels();
  restoreFromLibrary();
  refreshSaveState();
  paintCost();
}

async function restoreFromLibrary() {
  const videoId = getVideoId();
  if (!videoId) return;
  try {
    const saved = await getFromLibrary(videoId);
    // A quick navigation would otherwise paint this video's result over the
    // next. An analysis already running wins too: it repaints everything from
    // its own reply, and restoring under it only replaces the spinner with a
    // stale result while the buttons stay disabled.
    if (!saved || getVideoId() !== videoId || analyzing.has(videoId)) return;
    if (saved.summary) {
      lastSummary = saved.summary;
      showResult(saved.summary, saved.coveredSec);
    }
    lastChapters = saved.chapters || [];
    lastClips = saved.clips || [];
    lastVideoId = videoId;
    // A saved summary means the whole analysis ran, so an empty list is a
    // result ("No standalone clips found"), not an invitation to run it again.
    if (saved.summary || lastChapters.length) renderChapters(lastChapters);
    if (saved.summary || lastClips.length) renderClips(lastClips);
    // The result was drawn above before this video was recorded as the one on
    // screen, so the footer (Open in, Copy, Download) judged it empty and hid.
    paintFooter();
    if (!saved.summary && (saved.chapters?.length || saved.clips?.length)) {
      showState('result');
      paintSummaryPanel();
      selectTab(saved.chapters?.length ? 'chapters' : 'clips');
    }
  } catch { /* ignore */ }
}

// The player knows the length before anyone clicks, so the cost can be shown
// up front. During an ad the <video> element is the ad, so it is not trusted;
// the server measures what it watched and settles the difference either way.
function videoDuration() {
  if (adShowing()) return null;
  const v = document.querySelector('#movie_player video') || document.querySelector('video');
  if (v && Number.isFinite(v.duration) && v.duration > 0) return Math.round(v.duration);
  const label = document.querySelector('.ytp-time-duration')?.textContent?.trim() || '';
  const parts = label.split(':').map(Number);
  if (parts.length < 2 || parts.some(n => !Number.isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0) || null;
}

const adShowing = () => Boolean(document.querySelector('#movie_player')?.classList.contains('ad-showing'));

// Paid for by this account, here or on another computer: reopening it is free.
const ownsVideo = (a, videoId) =>
  Boolean(a?.signedIn && videoId && Array.isArray(a.owned) && a.owned.includes(videoId));

// The server measures each video itself. When it asked for more than the
// length on screen came to (PRICE_CHANGED in runAnalysis), its price is kept
// for that video, so the line shows it and the next press is made at it.
let quoted = null;

// What a press on this video costs, or null while there is no length to price.
function priceFor(sec) {
  if (sec === null) return null;
  const n = creditsFor(sec);
  return quoted && quoted.videoId === getVideoId() ? Math.max(n, quoted.n) : n;
}

// One unit everywhere: credits. A video costs one credit for every started 30
// minutes, so the price is said in credits rather than as a video that
// "counts as" several.
function creditWord(n) {
  return `${n} credit${n === 1 ? '' : 's'}`;
}

// The length exactly as YouTube's own clock shows it: 18:40, 2:26:40.
function clockLabel(sec) {
  const t = Math.floor(sec), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

async function paintCost() {
  const el = document.getElementById('yt-sum-usage');
  if (!el) return;
  let acct;
  try { acct = await chrome.runtime.sendMessage({ type: 'GET_ACCOUNT' }); } catch { return; }
  if (!acct) return;
  account = acct;

  const duration = videoDuration();
  const n = priceFor(duration);
  const num = (v) => {
    const s = document.createElement('span');
    s.className = 'yt-sum-n';
    s.textContent = String(v);
    return s;
  };

  // The button says only what it does; the price sits in the line right under
  // it, so it is read before the press. Past three hours only the start is
  // read, and that changes what the press does, so the button says it.
  // A video this account already paid for, here or on another computer,
  // reopens for nothing, and its button says so instead of a price.
  const videoId = getVideoId();
  const owned = ownsVideo(acct, videoId);
  const tooLong = duration !== null && duration > MAX_VIDEO_SECONDS + 60;
  const btn = document.getElementById('yt-sum-btn');
  if (btn) {
    btn.textContent = owned ? 'Open summary'
      : tooLong ? `Summarize first ${MAX_VIDEO_SECONDS / 3600}h`
      : 'Summarize';
  }

  // A receipt line: what this video costs on the left, what is left on the right.
  const cost = document.createElement('span');
  cost.className = 'yt-sum-usage-side';
  // "5 free credits" otherwise reads as five videos, and Find clips as a
  // second charge.
  cost.title = 'Summary, chapters and clips together: 1 credit per 30 min of video, up to 3 hours. Saving for later is free.';
  // One inline run: the side is a flex row, which would trim the spaces
  // around a numeral sitting mid-phrase. No length yet (an ad is playing, or
  // the player has not loaded): no price is promised, and the line says when
  // one will show.
  const run = document.createElement('span');
  run.className = 'yt-sum-usage-run';
  if (owned) run.append('Already yours · no credits needed');
  else if (duration === null) run.append(adShowing() ? 'Price shows when the ad ends' : 'Price shows when the video loads');
  else run.append(clockLabel(duration), ' video · ', creditWord(n));
  cost.append(run);

  const left = document.createElement('span');
  left.className = 'yt-sum-usage-side';
  if (!acct.signedIn) {
    // Signed out there is no balance to show. The free videos belong to a
    // Google account, which may already have used them on another computer,
    // so this states the allowance and never a count.
    if (!canSignIn()) {
      left.append('Sign-in unavailable');
    } else {
      left.append(num(acct.freeLimit || FREE_CREDITS), ' free credits a month');
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'yt-sum-more';
      go.textContent = 'Sign in';
      go.title = 'Sign in with Google to use your free credits';
      go.addEventListener('click', () => startSignIn(null, getVideoId()));
      left.append(go);
    }
  } else {
    const have = spendable(acct);
    appendBalance(left, acct, have, num);
    // The offer appears next to the count only once it matters: the count is
    // low, or this video costs more than is left. Before that it would just
    // be noise on every video.
    if (isLow(acct) || (!owned && duration !== null && have !== null && !canAfford(acct, n))) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'yt-sum-more';
      more.textContent = 'Get more';
      more.addEventListener('click', () => showPlans());
      left.append(more);
    }
  }

  el.textContent = '';
  el.append(cost, left);
  paintCoverage();
  settlePricePending(duration, n, owned);
}

// After a sign-in the line says whose credits these are for a moment, so
// someone who picked the wrong account in Google's chooser sees it before
// anything is spent.
const SIGNED_IN_FLASH_MS = 3000;
let signedInUntil = 0;
function flashSignedIn() {
  signedInUntil = Date.now() + SIGNED_IN_FLASH_MS;
  paintCost();
  setTimeout(paintCost, SIGNED_IN_FLASH_MS + 50);
}

// Coming back from paying is the most anxious moment, so the credits landing
// are said once, in the line that shows the balance, rather than the number
// quietly changing.
const PAID_FLASH_MS = 6000;
let paidFlash = { text: '', until: 0 };
function flashPaid(added) {
  paidFlash = { text: added > 0 ? `Payment received · ${creditWord(added)} added` : 'Payment received', until: Date.now() + PAID_FLASH_MS };
  paintCost();
  setTimeout(paintCost, PAID_FLASH_MS + 50);
}

function appendBalance(side, acct, have, num) {
  const parts = have === null ? [num('…'), ' credits left']
    : have === 0 ? ['No credits left']
    : [num(have), ` credit${have === 1 ? '' : 's'} left`];
  const paid = Date.now() < paidFlash.until;
  if (!paid && !(Date.now() < signedInUntil && acct.email)) return side.append(...parts);
  // An address can be wider than the column, so this run may wrap.
  side.classList.add('is-who');
  const run = document.createElement('span');
  run.className = 'yt-sum-usage-run';
  if (paid) run.append(paidFlash.text);
  else run.append(`Signed in as ${acct.email} · `, ...(have === 0 ? ['no credits left'] : parts));
  side.append(run);
}

// A press made while no price could be shown (an ad is playing, or the player
// has not loaded the video) waits for the length instead of letting the server
// charge for a number nobody saw. ask: a price was never seen before the
// press, so even 1 credit waits for a second one.
const PRICE_TICK_MS = 1000;
const PRICE_GIVE_UP_TICKS = 15;
let pricePending = null;

function waitForPrice(focus, videoId, { ask = false } = {}) {
  clearPricePending();
  // owner: who pressed. A sign-out or another account signing in before the
  // price shows makes the press nobody's to carry on.
  const p = { videoId, focus, ask, quiet: 0, seen: null, timer: null, owner: currentOwner().catch(() => null) };
  // durationchange and the ad watcher repaint the cost line, which settles
  // this; the tick is the backstop for a player that announces neither, and
  // gives up on one that never settles on a length (a live stream).
  p.timer = setInterval(() => {
    if (pricePending !== p) return;
    if (adShowing()) {
      p.quiet = 0;
      p.seen = null;
      return paintPriceWait();
    }
    if (++p.quiet >= PRICE_GIVE_UP_TICKS) {
      clearPricePending();
      return setIdleNote("Can't see this video's length yet. Reload the page and try again.");
    }
    if (videoDuration() !== null) return paintCost();
    paintPriceWait();
  }, PRICE_TICK_MS);
  pricePending = p;
  showState('idle');
  paintPriceWait();
  paintCost();
}

function paintPriceWait() {
  setIdleNote(adShowing() ? 'Waiting for the ad to end to show the price.' : 'Waiting for the video to load to show the price.');
}

function clearPricePending() {
  if (pricePending) clearInterval(pricePending.timer);
  pricePending = null;
}

// A waiting press let go of, with the line that said it was waiting.
function dropPricePending() {
  if (!pricePending) return;
  clearPricePending();
  setIdleNote('');
}

// Only the smallest price carries on by itself; anything more is shown and
// waits for a press made with it on screen.
async function settlePricePending(duration, n, owned) {
  const p = pricePending;
  if (!p || !steadyLength(p, duration)) return;
  clearPricePending();
  const [pressedBy, now] = await Promise.all([p.owner, currentOwner().catch(() => null)]);
  if (p.videoId !== getVideoId() || !pressedBy || pressedBy !== now) return setIdleNote('');
  if (owned || (n === 1 && !p.ask)) return runAnalysis(p.focus);
  askSecondPress(p.focus, n);
}

// YouTube plays the ad and the video in one player, which can go on reporting
// the ad's length for a moment after the ad ends. So a waiting press goes on
// only once two readings most of a second apart agree, with no ad between
// them. A wrong length that still gets through is refused by the server
// rather than charged (PRICE_CHANGED in runAnalysis).
const PRICE_STEADY_MS = 800;
function steadyLength(p, sec) {
  if (sec === null) {
    p.seen = null;
    return false;
  }
  const now = Date.now();
  if (p.seen?.sec === sec) return now - p.seen.at >= PRICE_STEADY_MS;
  p.seen = { sec, at: now };
  return false;
}

function askSecondPress(focus, n) {
  showState('idle');
  setIdleNote(`Press ${focus === 'clips' ? 'Find clips' : 'Summarize'} again to use ${creditWord(n)}.`);
}

function setIdleNote(text) {
  savedNoteOn = false;
  const el = document.getElementById('yt-sum-idle-note');
  if (!el) return;
  el.textContent = text;
  el.hidden = !text;
}

// The most one video can draw on. The server charges a video wholly to free
// credits or wholly to paid ones, never split, so the two are not added.
// paid === null on a linked account is unknown right now, not zero.
// The total, as the popup shows it. canAfford() below decides whether one
// video fits, since a single video is never paid half free, half paid.
function spendable(a) {
  const free = a?.free || 0;
  if (!a?.linked) return free;
  return typeof a.paid === 'number' ? free + a.paid : null;
}
const isLow = (a) => {
  const have = spendable(a);
  return a?.linked ? have !== null && have <= 3 : have <= 1;
};

// Same rule as the server: one video is paid wholly from free videos or
// wholly from paid ones.
function canAfford(a, n) {
  const paidOk = Boolean(a?.linked) && typeof a.paid === 'number' && a.paid >= n;
  return (a?.free || 0) >= n || paidOk;
}

// Short on both sides, though the two together would cover the video.
function splitShort(a, n) {
  const free = a?.free || 0;
  const paid = a?.linked && typeof a.paid === 'number' ? a.paid : 0;
  return free > 0 && paid > 0 && free < n && paid < n && free + paid >= n;
}

async function showPlans() {
  let acct = null;
  try { acct = await chrome.runtime.sendMessage({ type: 'GET_ACCOUNT' }); } catch { /* ignore */ }
  showPaywall({ error: 'MORE', account: acct || {} });
}

// Returning from a checkout tab is the moment a balance changes, so the
// account is re-read whenever YouTube comes back into view.
let lastAccountRefresh = 0;
async function refreshAccount() {
  if (Date.now() - lastAccountRefresh < 15000) return;
  lastAccountRefresh = Date.now();
  try {
    applyAccount(await chrome.runtime.sendMessage({ type: 'REFRESH_ACCOUNT' }));
  } catch { /* background not ready */ }
}

// What the open paywall was raised for, so a fresh account can be judged
// against it rather than against whatever video is playing now.
let paywall = { kind: null, needed: 1, key: '' };
const accountKey = (a) => JSON.stringify([a?.free, a?.linked, a?.paid, a?.status, a?.signedIn]);

function applyAccount(acct) {
  // Worked out before the repaint, so the line it draws already says so.
  const added = acct ? paymentAdded(acct) : null;
  if (added !== null) flashPaid(added);
  else paintCost();
  if (!acct) return;
  // A sign-out is final the moment it is stored, so the gate in runAnalysis
  // hears of it at once. A sign-in is believed only from GET_ACCOUNT, which
  // also checks for the session token (paintCost above re-reads it): the
  // account is written a moment before the token is.
  if (!acct.signedIn) account = { ...account, ...acct };
  else settleSignIn();
  const changed = accountKey(acct) !== paywall.key;
  // "More" is opened with videos already in hand, so only new ones close it.
  const settled = canAfford(acct, paywall.needed) && (changed || paywall.kind !== 'MORE');
  const wall = document.getElementById('yt-sum-upgrade');
  // The server says the checkout this browser just opened failed: waiting on
  // it any longer would only ever end in "Not confirmed yet".
  const waiting = confirmTimer !== null || Boolean(wall?.classList.contains('is-stalled'));
  const failed = !settled && waiting && acct.checkout === 'failed';
  if (settled || failed) stopConfirming();
  // A wait that settled although the balance before it was never known: the
  // payment is still said, without a number.
  if (settled && waiting && payment && payment.before === null) {
    payment = null;
    flashPaid(0);
  }
  if (!wall || wall.hidden) return;
  // Back to this video's own panel with its price showing, ready for the
  // press the payment was for. It is not pressed for them: that would spend
  // credits nobody asked to spend just now.
  if (settled) return showState(viewState);
  if (failed) return showPaymentFailed(acct);
  // Still short, but the account moved (a new subscriber whose credits have
  // not landed yet): the plan list must not offer them a subscription again.
  if (changed) {
    paywall.key = accountKey(acct);
    renderPlans(acct);
  }
}

// A checkout this panel opened, with the paid balance read once its tab was
// open (a sign-in on the way there can change it), so what the payment adds
// can be named when it lands. Kept for the half hour a checkout stays
// reusable, past a "Not now" or a move to another video. Free credits are
// left out, so a monthly reset is never taken for a payment.
const PAYMENT_WATCH_MS = 30 * 60 * 1000;
let payment = null;
const paidBalance = (a) => (!a?.linked ? 0 : typeof a.paid === 'number' ? a.paid : null);

async function watchPayment() {
  let a = null;
  try { a = await chrome.runtime.sendMessage({ type: 'GET_ACCOUNT' }); } catch { /* counted as unknown */ }
  payment = { before: a ? paidBalance(a) : null, until: Date.now() + PAYMENT_WATCH_MS };
}

// The credits a watched checkout added, once they show; null until then.
function paymentAdded(acct) {
  const p = payment;
  if (!p) return null;
  if (Date.now() > p.until || acct.signedIn === false) {
    payment = null;
    return null;
  }
  const now = paidBalance(acct);
  if (now === null || p.before === null || now <= p.before) return null;
  payment = null;
  return now - p.before;
}

// A payment lands by webhook some seconds after checkout, and the visibility
// refresh above is throttled and never fires if checkout opened in another
// window. So after a plan opens, the paywall polls for it.
// 12 a minute: the edge allows 30 per network, and a second tab or the popup
// confirming at the same time must not push either into "Too many requests".
// Ten minutes of this tab in view, because a bank's one-time code or 3-D
// Secure often takes more than two, and coming back to "Not confirmed yet"
// reads as a failed payment.
const CONFIRM_EVERY_MS = 5000;
const CONFIRM_FOR_MS = 10 * 60 * 1000;
let confirmTimer = null;
let confirmUntil = 0;
let confirmChecking = false;
// When this tab was last hidden: time away is added back to the deadline.
let hiddenSince = 0;

function setConfirming(on) {
  const wall = document.getElementById('yt-sum-upgrade');
  wall?.classList.toggle('is-confirming', on);
  wall?.classList.remove('is-stalled');
  const box = document.getElementById('yt-sum-confirm');
  if (box) box.hidden = !on;
}

function startConfirming() {
  setConfirming(true);
  document.getElementById('yt-sum-confirm')?.classList.remove('is-stalled');
  setText('yt-sum-confirm-label', 'Waiting for payment in the Dodo tab');
  confirmUntil = Date.now() + CONFIRM_FOR_MS;
  clearInterval(confirmTimer);
  confirmTimer = setInterval(checkPayment, CONFIRM_EVERY_MS);
}

// Also what "Choose a different plan" does: the plans come back as they were.
function stopConfirming() {
  clearInterval(confirmTimer);
  confirmTimer = null;
  setConfirming(false);
}

// Past the deadline "Check again" stays, and the plans stay folded behind
// "Choose a different plan": spread out again under "Not confirmed yet" they
// read as "your payment failed, pay again" to someone whose bank was slow.
function stallConfirming() {
  clearInterval(confirmTimer);
  confirmTimer = null;
  document.getElementById('yt-sum-confirm')?.classList.add('is-stalled');
  document.getElementById('yt-sum-upgrade')?.classList.add('is-stalled');
  setText('yt-sum-confirm-label', 'Not confirmed yet');
}

async function checkPayment() {
  // The paywall is gone: whatever this was watching for is no longer on
  // screen, and the account is re-read on the next open anyway.
  const wall = document.getElementById('yt-sum-upgrade');
  if (!wall || wall.hidden) return stopConfirming();
  if (!chrome.runtime?.id) return stallConfirming();
  // Nothing here is seen while they pay in Dodo's tab, and coming back to this
  // one checks at once (see the visibility listener). Only time spent on this
  // tab counts toward the deadline, so a long bank check never comes back to
  // "Not confirmed yet" before a single look.
  if (document.hidden || confirmChecking) return;
  if (Date.now() > confirmUntil) return stallConfirming();
  confirmChecking = true;
  try {
    const acct = await chrome.runtime.sendMessage({ type: 'REFRESH_ACCOUNT' });
    lastAccountRefresh = Date.now();
    applyAccount(acct);
  } catch { /* next tick tries again */ } finally {
    confirmChecking = false;
  }
}

let lastFocus = 'summary';

// One call returns the summary, chapters and clips together, so every entry
// point runs the same analysis and only the tab it lands on differs.
async function runAnalysis(focus = 'summary') {
  const meta = getVideoMeta();
  if (meta.videoId && analyzing.has(meta.videoId)) return;
  lastFocus = focus;
  if (!meta.videoId) return showError('NO_VIDEO');
  // The price this press was made at: null when none was on screen.
  const sec = videoDuration();
  const priced = priceFor(sec);
  const owned = ownsVideo(account, meta.videoId);
  // The one gate every Summarize, Find clips, Find chapters and Try again
  // passes. It reads the cached account because nothing may be awaited before
  // setBusy below: that is what stops a double click starting two runs. The
  // server is the real gate; this only spares a signed-out click the trip.
  if (account && !account.signedIn) return startSignIn(focus, meta.videoId, { priced });
  if (priced === null && !owned) return waitForPrice(focus, meta.videoId);
  clearPricePending();
  setIdleNote('');

  setText('yt-sum-loading-label', loadingLabel(focus, sec, owned));
  const leave = document.getElementById('yt-sum-loading-leave');
  if (leave) leave.hidden = owned;
  hideNudge();
  paintLoadingNote();
  showState('loading');
  setBusy(meta.videoId, true);

  // Past 40 seconds a quiet skeleton reads as a hang, so the label says what
  // is happening. Opening a summary already paid for is quick and is not
  // "reading" anything.
  let joining = false;
  const stall = owned ? null : setTimeout(() => {
    if (!joining && getVideoId() === meta.videoId) setText('yt-sum-loading-label', `Still reading · ${waitLabel(sec, 'some videos take a few minutes')}`);
  }, 40000);

  try {
    // Who asked. If someone signs out or switches accounts before the answer
    // lands, it belongs to the one who asked and is not shown to the next.
    const ownerAtStart = await currentOwner();
    // The server waits half a minute on a run of this video started elsewhere
    // (another tab, the popup's queue) before answering IN_PROGRESS. Long
    // videos take longer than that, so one more wait is taken here, with the
    // label saying why, before the person is asked to try again themselves.
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await chrome.runtime.sendMessage({
        type: 'ANALYZE',
        videoId: meta.videoId,
        durationSec: videoDuration(),
        // The most this press agreed to: the server refuses rather than
        // charge more. A video this account owns showed no price.
        priced: owned ? null : priced,
        hotspots: await collectHotspots(),
        entry: meta,
      });
      if (res?.error !== 'IN_PROGRESS' || attempt >= 1 || getVideoId() !== meta.videoId) break;
      joining = true;
      setText('yt-sum-loading-label', 'Already started elsewhere. Waiting for it.');
    }

    // A refused sign-in drops the session itself, which also reads as a change
    // of account: that one goes on to ask for the sign-in below.
    if (!SIGNIN_ERRORS.has(res?.error) && await currentOwner() !== ownerAtStart) {
      if (getVideoId() !== meta.videoId) return paintCost();
      // Released first, or the new account's own saved copy is not restored.
      setBusy(meta.videoId, false);
      return showOwnersView();
    }

    // After a navigation the panel belongs to another video; only its cost
    // line still needs the balance this call may have changed.
    if (res?.error) {
      if (getVideoId() !== meta.videoId) return paintCost();
      // The cached account said signed in, but the server knows better (an
      // expired or refused session). Returned, never awaited: the finally
      // below must release this video before the sign-in resumes it, or the
      // resumed run meets its own guard above and does nothing.
      if (SIGNIN_ERRORS.has(res.error)) {
        return startSignIn(focus, meta.videoId, { expired: res.error === 'AUTH_EXPIRED' || Boolean(res.authExpired), priced });
      }
      // The server measured more than the length on screen came to (a
      // player still reporting an ad's length, say). Nothing was charged:
      // its price is shown and waits for a press made with it on screen.
      if (res.error === 'PRICE_CHANGED' && res.needed > 0) {
        quoted = { videoId: meta.videoId, n: res.needed };
        paintCost();
        return askSecondPress(focus, res.needed);
      }
      if (PAYWALL_ERRORS.has(res.error)) return showPaywall(res);
      return showError(res);
    }

    // The service worker has already put the result in the library — it
    // outlives this tab, so a tab closed mid-run still keeps what was paid for.
    if (getVideoId() !== meta.videoId) return paintCost();

    lastSummary = res.summary;
    lastChapters = res.chapters || [];
    lastClips = res.clips || [];
    lastVideoId = meta.videoId;
    showResult(res.summary, res.coveredSec);
    // Reopened a video this account paid for before, maybe on another
    // computer: the line under the result says nothing was taken.
    if (res.alreadyYours && !res.charged) {
      const extra = document.getElementById('yt-sum-saved-extra');
      if (extra) extra.hidden = false;
    }
    renderChapters(lastChapters);
    renderClips(lastClips);
    selectTab(focus);
    paintCost();
    if (res.charged > 0) paintResultNudge();
  } catch (err) {
    // An update mid-call rejects this copy's message; the panel on the page
    // now belongs to the fresh copy and must not show this copy's error.
    if (!chrome.runtime?.id) return;
    if (getVideoId() !== meta.videoId) return paintCost();
    showError('UNKNOWN');
  } finally {
    clearTimeout(stall);
    setBusy(meta.videoId, false);
  }
}

// What the wait is, said with the length the panel already knows. A video
// this account owns opens the copy it paid for, so nothing is "read".
function loadingLabel(focus, sec, owned) {
  if (owned) return 'Opening your summary';
  const doing = focus === 'clips' ? 'Finding clips' : focus === 'chapters' ? 'Mapping chapters' : 'Reading the video';
  return sec === null ? doing : `${doing} · ${waitLabel(sec, 'usually under a minute')}`;
}

// Over 30 minutes a video is read in parts, and a 3-hour one takes about 4½.
function waitLabel(sec, short) {
  return sec !== null && creditsFor(sec) > 1 ? 'long videos take up to 5 minutes' : short;
}

// The wait for a result is the one moment the user is already looking at the
// panel with nothing to do, so the heads-up about the last free video goes here.
async function paintLoadingNote() {
  const note = document.getElementById('yt-sum-loading-note');
  if (!note) return;
  note.hidden = true;
  let a = null;
  try { a = await chrome.runtime.sendMessage({ type: 'GET_ACCOUNT' }); } catch { return; }
  if (!a || !a.signedIn) return;
  // Reopening a video this account already paid for spends nothing.
  const id = getVideoId();
  if (id && Array.isArray(a.owned) && a.owned.includes(id)) return;
  const n = priceFor(videoDuration()) ?? 1;
  if (spendable(a) !== n) return;
  note.textContent = n === 1 ? 'Using your last credit' : `Using your last ${n} credits`;
  note.hidden = false;
}

async function paintResultNudge() {
  const videoId = getVideoId();
  let a = null;
  try { a = await chrome.runtime.sendMessage({ type: 'GET_ACCOUNT' }); } catch { return; }
  if (!a || spendable(a) !== 0 || getVideoId() !== videoId || !chrome.runtime?.id) return;
  const back = futureDate(a.resetsOn);
  setText('yt-sum-nudge-text', a.linked
    ? 'No credits left'
    : `No free credits left${back ? ` · back to ${FREE_CREDITS} on ${back}` : ''}`);
  const box = document.getElementById('yt-sum-nudge');
  if (box) box.hidden = false;
}

function hideNudge() {
  const box = document.getElementById('yt-sum-nudge');
  if (box) box.hidden = true;
}

// Videos with an analysis in flight. The buttons are held only while the user
// is on one of them: after navigating to another video they must work, and the
// late reply for the old one must not re-enable or disable them.
const analyzing = new Set();

function setBusy(videoId, value) {
  if (videoId) {
    if (value) analyzing.add(videoId);
    else analyzing.delete(videoId);
  }
  // Google's window being open holds them too, so a second click cannot start
  // a second sign-in or a run.
  const held = analyzing.has(getVideoId()) || signInWait;
  for (const id of ['yt-sum-btn', 'yt-sum-find-clips', 'yt-sum-retry', 'yt-sum-summary-from-tab', 'yt-sum-chapters-btn', 'yt-sum-clips-btn']) {
    const el = document.getElementById(id);
    if (el) el.disabled = held;
  }
}

const PAYWALL_ERRORS = new Set(['LIMIT_REACHED', 'NO_CREDITS']);
// Never a paywall and never a generic error: each of these opens Google.
const SIGNIN_ERRORS = new Set(['SIGNIN_REQUIRED', 'AUTH_REQUIRED', 'AUTH_EXPIRED']);

function shortDate(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : null;
}

// The stored account is shown before the server is asked again, so someone
// coming back after a couple of months would otherwise be told their free
// videos reset on a date that has already gone by.
function futureDate(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime()) || d.getTime() < Date.now()) return null;
  return shortDate(iso);
}

function showPaywall(res) {
  const a = res.account || {};
  const needed = res.needed || creditsFor(videoDuration());
  stopConfirming();
  // Opened while a press waited for the price: the plans stay up when the
  // ad ends rather than giving way to that press.
  dropPricePending();
  paywall = { kind: res.error, needed, key: accountKey(a) };
  // Someone with some credits, but fewer than this video needs, is not "out":
  // they are told the price, what they have, and both ways forward.
  const shortBy = (have) => `This video needs ${creditWord(needed)} and you have ${have}. Buy more credits, or try a shorter video.`;
  let title = 'No credits left';
  let msg = '';
  let hint = '';
  if (res.error === 'MORE') {
    title = 'Get more credits';
    const have = spendable(a);
    // Signed out there is no balance to quote.
    msg = !a.signedIn || have === null ? '' : have === 0 ? 'No credits left' : `${creditWord(have)} left`;
  } else if (res.error === 'LIMIT_REACHED') {
    const back = futureDate(a.resetsOn);
    if (a.free > 0) {
      title = 'Not enough credits';
      msg = shortBy(a.free);
    } else {
      msg = back ? `You get ${FREE_CREDITS} free credits again on ${back}. Or buy more below.` : 'Buy more below.';
    }
  } else if (res.error === 'NO_CREDITS') {
    const renews = a.status === 'active' ? shortDate(a.renewsAt) : null;
    const have = spendable(a) || 0;
    if (splitShort(a, needed)) {
      // The balance line adds the two together, so "needs 3 and you have 4"
      // would read as a billing bug. The server takes one video from one side.
      title = 'Not enough credits';
      msg = `This video needs ${creditWord(needed)}. One video is paid from your free credits (${a.free}) or your paid credits (${a.paid}), not both.`;
    } else if (have) {
      title = 'Not enough credits';
      msg = shortBy(have);
    } else {
      const plan = PLANS.find(p => p.id === a.plan && p.per !== 'once');
      const bigger = plan && a.status === 'active' && PLANS.some(p => p.per !== 'once' && p.credits > plan.credits);
      msg = [plan ? `You've used this month's ${plan.credits} ${plan.name} credits.` : '',
        renews ? `More on ${renews}.` : '',
        bigger ? 'Upgrade for more each month, or buy 20 once.' : 'Buy 20 more once below.'].filter(Boolean).join(' ');
    }
  }
  hint = '1 credit for every 30 minutes of video, up to 3 hours.';
  // A subscriber whose card bounced has no videos and, until now, no reason
  // given. That reads as the product breaking rather than as something they
  // can fix, which is the most expensive way to lose someone who already paid.
  if (a.linked && (a.status === 'past_due' || a.status === 'on_hold')) {
    title = 'Your card was declined';
    msg = 'Update it to get your credits back';
    hint = '';
  }

  setText('yt-sum-upgrade-title', title);
  setText('yt-sum-upgrade-msg', msg);
  const msgEl = document.getElementById('yt-sum-upgrade-msg');
  if (msgEl) msgEl.title = hint;
  renderPlans(a);
  showState('upgrade');
}

// The account as GET_ACCOUNT last gave it, for the synchronous gate in
// runAnalysis. null until the first read; the server catches a click before it.
let account = null;
// True while Google's window is open for this panel.
let signInWait = false;
// True once that wait has gone on long enough to suggest where the window is.
let signInSlow = false;
const SIGNIN_SLOW_MS = 8000;
// What was clicked, { videoId, focus, priced }, so it can carry on once the
// person is signed in. priced: the credits on screen at the press, or null.
let signInResume = null;
let signInExpired = false;

// The background is the side that signs in, so its word wins; the bundled
// check covers the moment before its first reply.
function canSignIn() {
  return typeof account?.signInAvailable === 'boolean' ? account.signInAvailable : signInConfigured();
}

function signInOpen() {
  const el = document.getElementById('yt-sum-signin');
  return Boolean(el && !el.hidden);
}

// One click: Summarize opens Google, and the summary runs when it closes.
async function startSignIn(focus, videoId, { expired = false, priced = null } = {}) {
  // One Google window at a time; the background shares it between callers too.
  // A later call joins the open one: it brings the waiting prompt back (a run
  // refused mid-wait would otherwise leave its skeleton up) and, if it carries
  // an action, that becomes what runs afterwards.
  if (signInWait) {
    if (focus && videoId) signInResume = { videoId, focus, priced };
    showState('signin');
    return;
  }
  signInResume = focus && videoId ? { videoId, focus, priced } : null;
  // The account check on page load can be what found the refused session, so
  // the cached account says so even when no run was refused.
  signInExpired = expired || Boolean(account && (account.authExpired || account.renewHint));
  if (!canSignIn()) return showSignIn('unavailable');
  signInWait = true;
  signInSlow = false;
  showSignIn('waiting');
  setBusy();
  // Google's window can open behind the browser or on another screen, and an
  // extension can neither bring it forward nor close it, so after a while the
  // prompt says where to look.
  const slow = setTimeout(() => { signInSlow = true; paintSignInSlow(); }, SIGNIN_SLOW_MS);
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: 'SIGN_IN' });
  } catch {
    // The service worker can be stopped while Google's window is open, which
    // drops the reply. The account read below says whether it got that far.
    res = { error: 'SIGNIN_FAILED' };
  }
  clearTimeout(slow);
  signInWait = false;
  signInSlow = false;
  paintSignInSlow();
  // An update mid-sign-in orphans this copy; the panel is the fresh copy's.
  if (!chrome.runtime?.id) return;
  // Read before anything resumes: the gate in runAnalysis trusts this cache,
  // and a stale "signed out" there would send the person straight back to
  // Google.
  try {
    const a = await chrome.runtime.sendMessage({ type: 'GET_ACCOUNT' });
    if (a) account = a;
  } catch { /* keep the last one */ }
  setBusy();
  paintCost();
  if (account?.signedIn) return resumeAfterSignIn();
  // Dismissed with "Not now", or a saved summary took its place: nothing to ask.
  if (!signInOpen()) return;
  const code = res?.error || 'SIGNIN_FAILED';
  showSignIn(code === 'SIGNIN_CANCELLED' ? 'cancelled' : 'failed', code);
}

// Only what the prompt on screen still offers, and only on the video it was
// clicked on: after a navigation, the new video is never charged unasked.
// It carries on by itself only where nothing can surprise anyone: a video this
// account already owns, or one whose price of 1 credit was on screen at the
// press. Anything else comes back with its price and waits for a second press,
// since the first one may have been made before any number was seen.
function resumeAfterSignIn() {
  const want = signInResume;
  signInResume = null;
  if (!signInOpen()) return;
  showState(viewState);
  if (!want || want.videoId !== getVideoId()) return;
  const n = priceFor(videoDuration());
  if (ownsVideo(account, want.videoId) || (want.priced === 1 && n === 1)) return runAnalysis(want.focus);
  if (n === null) return waitForPrice(want.focus, want.videoId, { ask: true });
  askSecondPress(want.focus, n);
}

// Sign-in finished somewhere else (the popup, another tab) while this prompt
// was up and not waiting on a window of its own.
async function settleSignIn() {
  if (signInWait || !signInOpen()) return;
  let a = null;
  try { a = await chrome.runtime.sendMessage({ type: 'GET_ACCOUNT' }); } catch { return; }
  // Before the session token lands this still reads signed out; the storage
  // listener calls again when it does.
  if (!a?.signedIn || signInWait || !chrome.runtime?.id) return;
  account = a;
  resumeAfterSignIn();
}

// 'waiting' while Google's window is open, 'cancelled' or 'failed' once it
// closes without a session, 'unavailable' in a build that has no client id and
// can never sign in.
function showSignIn(mode, code = '') {
  const off = mode === 'unavailable';
  setText('yt-sum-signin-title', off ? "Sign-in isn't set up"
    : signInExpired ? 'Your sign-in expired' : 'Sign in to summarize');
  // "5 free credits" otherwise reads as five videos.
  setText('yt-sum-signin-msg', off
    ? "This version can't sign in, so it can't summarize. Saved summaries still open."
    : `Free credits need a Google account: ${FREE_CREDITS} a month, on any computer. 1 credit covers up to 30 minutes of video, with summary, chapters and clips together.`);
  const wait = document.getElementById('yt-sum-signin-wait');
  if (wait) wait.hidden = mode !== 'waiting';
  // Red is for a real failure. Closing Google's window is a choice.
  const line = document.getElementById('yt-sum-signin-error');
  if (line) {
    const said = mode === 'failed' || mode === 'cancelled';
    line.textContent = said ? humanError(mode === 'cancelled' ? 'SIGNIN_CANCELLED' : code) : '';
    line.classList.toggle('is-neutral', mode === 'cancelled');
    line.hidden = !said;
  }
  // A work or school account's admin can block new apps, and Google's block
  // page closes like a cancel, so retrying the same account never works. Grey,
  // because closing the window on purpose is not a fault either.
  const admin = document.getElementById('yt-sum-signin-admin');
  if (admin) admin.hidden = !(mode === 'cancelled' || (mode === 'failed' && ADMIN_BLOCKABLE.has(code)));
  paintSignInSlow();
  const go = document.getElementById('yt-sum-signin-go');
  if (go) go.hidden = off || mode === 'waiting';
  const privacy = document.getElementById('yt-sum-signin-privacy');
  if (privacy) privacy.hidden = off;
  showState('signin');
}

// Google's own refusals; a dropped connection or a server fault is not one.
const ADMIN_BLOCKABLE = new Set(['SIGNIN_FAILED', 'SIGNIN_REFUSED']);

function paintSignInSlow() {
  const el = document.getElementById('yt-sum-signin-slow');
  if (el) el.hidden = !(signInWait && signInSlow);
}

// The checkout was refused or abandoned. The plans come straight back so a
// retry is one click, and the sub line answers the first worry.
function showPaymentFailed(acct) {
  paywall.key = accountKey(acct);
  setText('yt-sum-upgrade-title', "Payment didn't go through");
  setText('yt-sum-upgrade-msg', 'Nothing was charged');
  const msgEl = document.getElementById('yt-sum-upgrade-msg');
  if (msgEl) msgEl.title = '';
  renderPlans(acct);
  showState('upgrade');
}

function renderPlans(acct) {
  const wrap = document.getElementById('yt-sum-plans');
  const err = document.getElementById('yt-sum-plans-error');
  if (!wrap) return;
  const packWrap = document.getElementById('yt-sum-pack');
  wrap.textContent = '';
  if (packWrap) { packWrap.textContent = ''; packWrap.hidden = true; }
  if (err) err.hidden = true;
  paintPlansWho(acct);
  const subscribed = acct.linked && ['active', 'on_hold', 'past_due'].includes(acct.status);
  const current = subscribed ? PLANS.find(p => p.id === acct.plan && p.per !== 'once') : null;
  // As other subscriptions do: a subscriber in good standing sees their own
  // plan marked and the bigger ones offered as upgrades. A second
  // subscription would bill twice, so the switch happens on Dodo's account
  // page, which credits the unused part of the old plan.
  const canUpgrade = Boolean(current) && acct.status === 'active';

  for (const p of PLANS) {
    // The one-off pack buys the same 20 credits as Starter for a dollar more,
    // because it does not renew. Lined up beside the plans that reads as a
    // pricing mistake, so it sits underneath as a quiet alternative instead.
    if (p.per === 'once') continue;
    if (subscribed && !(canUpgrade && p.credits >= current.credits)) continue;
    const isCurrent = canUpgrade && p.id === current.id;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'yt-sum-plan' + (subscribed ? (isCurrent ? ' is-current' : ' is-upgrade') : (p.best ? ' is-best' : ''));
    if (isCurrent) btn.disabled = true;
    const name = document.createElement('span');
    name.className = 'yt-sum-plan-name';
    name.textContent = p.name;
    const credits = document.createElement('span');
    credits.className = 'yt-sum-plan-credits';
    credits.textContent = `${p.credits} credits`;
    const price = document.createElement('span');
    price.className = 'yt-sum-plan-price';
    price.textContent = p.price;
    const per = document.createElement('small');
    per.textContent = p.per === 'once' ? ' once' : p.per;
    btn.title = isCurrent ? 'Your current plan'
      : subscribed ? `Opens your account page on Dodo Payments: choose Change plan there. ${p.credits} credits every month.`
      : p.per === 'once' ? `${p.credits} credits, once. Use within a year.` : `${p.credits} credits every month.`;
    price.appendChild(per);
    btn.append(name, credits, price);
    if (!isCurrent) btn.addEventListener('click', () => buy(btn, subscribed ? { type: 'OPEN_PORTAL' } : { type: 'CHECKOUT', plan: p.id }));
    wrap.appendChild(btn);
  }

  if (subscribed) {
    const manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'yt-sum-secondary yt-sum-manage';
    const broken = acct.status === 'past_due' || acct.status === 'on_hold';
    manage.textContent = broken ? 'Fix payment' : 'Manage plan';
    // Manage plan is for invoices or cancelling, so nothing is waited for.
    // Fixing a declined card is a payment, and its credits are watched for.
    manage.addEventListener('click', () => buy(manage, { type: 'OPEN_PORTAL' }, { wait: broken }));
    wrap.appendChild(manage);
  }

  const pack = PLANS.find(p => p.per === 'once');
  if (packWrap && pack) {
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'yt-sum-pack-link';
    // A subscriber sees no plans above it, so there is nothing for "or" to follow.
    link.textContent = subscribed
      ? `Buy ${pack.credits} more credits once: ${pack.price}`
      : `or buy ${pack.credits} credits once, no subscription: ${pack.price}`;
    link.title = `${pack.credits} credits for one payment. Use them within a year.`;
    link.addEventListener('click', () => buy(link, { type: 'CHECKOUT', plan: pack.id }));
    packWrap.appendChild(link);
    packWrap.hidden = false;
  }
}

// Credits and plans go to the Google account signed in to Roughcut, not to the
// email typed at Dodo, so the plans say whose they are before anyone pays.
// "Not you?" signs out; switching straight to another account comes later.
function paintPlansWho(acct) {
  const who = document.getElementById('yt-sum-plans-who');
  if (!who) return;
  const email = acct?.signedIn ? acct.email || (account?.signedIn && account.email) : null;
  setText('yt-sum-plans-email', email ? `For ${email}` : '');
  who.hidden = !email;
}

async function signOutHere() {
  try { await chrome.runtime.sendMessage({ type: 'SIGN_OUT' }); } catch { return; }
  // The stored change brings this account's view down (see followOwner); the
  // note says what happened and what to do next.
  setIdleNote('Signed out. Sign in with your own Google account.');
}

// Closing Google's window is a choice, not a fault, and a checkout still open
// is a way on, not a failure: neither is said in red.
const NEUTRAL_PLAN_ERRORS = new Set(['SIGNIN_CANCELLED', 'CHECKOUT_OPEN']);

function sayUnderPlans(text, neutral) {
  const err = document.getElementById('yt-sum-plans-error');
  if (!err) return;
  err.textContent = text;
  err.classList.toggle('is-neutral', neutral);
  err.hidden = false;
}

// A first purchase holds one checkout open for a quarter of an hour (see
// handleCheckout on the server), which names it and when the hold ends.
// Clicking that same plan reopens it at once; another plan waits until then.
function checkoutOpenText(res) {
  const p = PLANS.find(x => x.id === res.plan);
  if (!p) return ERROR_TEXT.CHECKOUT_OPEN;
  const once = p.per === 'once';
  const d = res.retryAt ? new Date(res.retryAt) : null;
  const at = d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  return `Your ${once ? `${p.price} pack` : p.name} checkout is still open. Click ${once ? `the ${p.price} link` : p.name} to reopen it, or choose another plan ${at ? `after ${at}` : 'in 15 minutes'}.`;
}

// wait: whether this opens a payment to watch for. Manage plan does not.
async function buy(btn, message, { wait = true } = {}) {
  btn.disabled = true;
  btn.classList.add('is-opening');
  try {
    const res = await chrome.runtime.sendMessage(message);
    if (res?.error) {
      sayUnderPlans(res.error === 'CHECKOUT_OPEN' ? checkoutOpenText(res) : humanError(res.error), NEUTRAL_PLAN_ERRORS.has(res.error));
      return;
    }
    // A plan clicked by someone the server knows is already subscribed lands
    // on the account page too, where nothing is being bought.
    if (!wait || (res?.portal && message.type === 'CHECKOUT')) {
      sayUnderPlans('Your Dodo account page opened in a new tab.', true);
      return;
    }
    startConfirming();
    watchPayment();
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-opening');
  }
}

// Users should never see a raw error code. None of these say whether the
// video was counted: that is known only from the reply (see showError).
const ERROR_TEXT = {
  LIMIT_REACHED: 'Not enough free credits left.',
  TIMEOUT: 'Took too long. Try again.',
  NO_CREDITS: 'Not enough credits left.',
  CHECKOUT_OPEN: 'You already opened a payment page. Finish it there, or try again in 15 minutes.',
  RATE_LIMITED: 'Too many requests. Wait a minute.',
  BILLING_UNAVAILABLE: 'Checkout is down. Try again shortly.',
  NETWORK: 'No connection. Check your internet.',
  // The browser is online, so it is Roughcut's server that did not answer.
  SERVER_DOWN: "Roughcut isn't answering right now. Try again in a few minutes.",
  UPSTREAM_FAILED: 'No response. Try again.',
  // The server remembers these five for six hours (see REMEMBERED_ERRORS), so
  // the message neither blames the video's owner nor promises a retry.
  TRUNCATED_RESPONSE: "Roughcut couldn't make a summary of this video.",
  BAD_SHAPE: "Roughcut couldn't make a summary of this video.",
  BAD_JSON: "Roughcut couldn't make a summary of this video.",
  MODEL_DECLINED: "Roughcut couldn't make a summary of this video.",
  EMPTY_RESPONSE: "Roughcut couldn't make a summary of this video.",
  // Google can't open it for our server: private, members-only, removed.
  VIDEO_UNAVAILABLE: "Roughcut can't open this video. Private and members-only videos can't be read.",
  // showError says when it lifts; this is only the fallback for other callers.
  DAILY_LIMIT: "Roughcut has reached today's free limit.",
  TOO_MANY_VIDEOS: 'Up to 12 videos at once.',
  IN_PROGRESS: 'Already running. Try again shortly.',
  CAPACITY: 'Busy right now. Try again shortly.',
  NEED_TWO_VIDEOS: 'Select two summarized videos.',
  NO_VIDEO: "Can't find the video. Reload the page.",
  SIGNIN_REQUIRED: 'Sign in with Google to summarize.',
  AUTH_REQUIRED: 'Sign in with Google to continue.',
  AUTH_EXPIRED: 'Your sign-in expired. Sign in again.',
  // The server side of sign-in. A build with no client id never gets this
  // far: the panel says so before anyone clicks.
  SIGNIN_UNAVAILABLE: "Sign-in isn't available right now. Try again shortly.",
  SIGNIN_CANCELLED: 'Sign-in was cancelled.',
  SIGNIN_FAILED: "Sign-in didn't complete. Try again.",
  SIGNIN_REFUSED: "Google didn't accept the sign-in. Try again.",
  BAD_AUTH_REQUEST: "Sign-in didn't complete. Try again.",
};

function humanError(err) {
  const raw = typeof err === 'string' ? err : err?.error || err?.message || '';
  // "No connection" while YouTube plays fine sends people to restart their
  // Wi-Fi. A 5xx with no code of ours is Cloudflare answering for the server.
  if ((raw === 'NETWORK' && navigator.onLine !== false) || /^SERVICE_5\d\d$/.test(raw)) return ERROR_TEXT.SERVER_DOWN;
  if (ERROR_TEXT[raw]) return ERROR_TEXT[raw];
  // Anything unmapped — a new server code, or a browser message like "Could
  // not establish connection" — reads the same to the person looking at it.
  return 'Something went wrong. Try again.';
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

let viewState = 'idle';
function showState(state) {
  // Loading is passed through rather than remembered: collapsing it to idle
  // meant that declining the paywall after a second analysis discarded the
  // result on screen, which the person had already been charged for. The
  // sign-in prompt is passed through too, so "Not now" returns to whatever
  // was underneath, a saved summary included.
  if (state !== 'upgrade' && state !== 'loading' && state !== 'signin') viewState = state;
  ['idle', 'loading', 'result', 'error', 'upgrade', 'signin'].forEach(s => {
    const el = document.getElementById(`yt-sum-${s}`);
    if (el) el.hidden = s !== state;
  });
  paintFooter();
}

// A retry only repeats these: the server remembers the first five for six
// hours (FAIL_TTL), the day's limit lifts only at its reset, and a video Google
// cannot open stays closed. Try again is hidden for them; where trying later
// can work, Save for later takes its place.
const REMEMBERED_ERRORS = new Set(['TRUNCATED_RESPONSE', 'BAD_SHAPE', 'BAD_JSON', 'EMPTY_RESPONSE', 'MODEL_DECLINED']);
const LATER_ERRORS = new Set([...REMEMBERED_ERRORS, 'DAILY_LIMIT']);
const NO_RETRY_ERRORS = new Set([...LATER_ERRORS, 'VIDEO_UNAVAILABLE']);

// Named for what was pressed: Find clips failing is not "Couldn't summarize".
const ERROR_TITLES = { summary: "Couldn't summarize", clips: "Couldn't find clips", chapters: "Couldn't find chapters" };

// Takes a server reply or a plain message. A failure after the charge can
// still count the video, so "No credits used." is said only when charged: 0.
function showError(err) {
  const code = String((typeof err === 'string' ? err : err?.error) || '');
  // A sign-in problem stops before anything could be counted, so saying so
  // would answer a question nobody asked.
  const signIn = /^(SIGNIN_|AUTH_)/.test(code);
  const kept = err && typeof err === 'object' && err.charged === 0 && !signIn ? ' No credits used.' : '';
  setText('yt-sum-error-title', ERROR_TITLES[lastFocus] || ERROR_TITLES.summary);
  setText('yt-sum-error-msg', (code === 'DAILY_LIMIT' ? dailyLimitText(err) : humanError(err)) + kept);
  const retry = document.getElementById('yt-sum-retry');
  if (retry) retry.hidden = NO_RETRY_ERRORS.has(code);
  const save = document.getElementById('yt-sum-error-save');
  if (save) save.hidden = !LATER_ERRORS.has(code);
  const note = document.getElementById('yt-sum-error-note');
  if (note) note.hidden = true;
  refreshSaveState();
  showState('error');
}

// The day's allowance is Roughcut's own spending cap, not a busy moment, and
// it lifts at midnight UTC: said as a time in the person's own day. Customers
// draw on a separate allowance, so their message does not say "free".
function dailyLimitText(err) {
  const d = err?.resetsAt ? new Date(err.resetsAt) : null;
  const ok = d && !Number.isNaN(d.getTime());
  const time = ok ? d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  const when = !ok ? 'tomorrow'
    : d.toDateString() === new Date().toDateString() ? `at ${time}` : `tomorrow at ${time}`;
  return err?.pool === 'paid'
    ? `Roughcut has reached today's limit. Summaries work again ${when}.`
    : `Roughcut has reached today's free limit. Free summaries work again ${when}.`;
}

// Past three hours only the start is read: "First 3h of 4h 17m". Said above
// the takeaways and as the first line of whatever is copied, downloaded or
// handed to an AI, so neither the reader nor whoever gets a copy takes it for
// the whole video. '' when the read covered it all.
let lastCoverage = null;
function coverageLabel() {
  const c = lastCoverage;
  if (!c || c.videoId !== getVideoId() || !c.coveredSec) return '';
  // Without a length, a read that stopped at the three-hour mark still says
  // so, so the label does not wait for the player: during an ad it reports
  // the ad's length, not the video's.
  return coverageText(c.coveredSec, videoDuration());
}

// A saved result can open before the player knows the length, so this runs
// again from paintCost, which every change of length triggers.
function paintCoverage() {
  const el = document.getElementById('yt-sum-coverage');
  if (!el) return;
  el.textContent = coverageLabel();
  el.hidden = !el.textContent;
}

function showResult(summary, coveredSec = null) {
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
  lastCoverage = { videoId: getVideoId(), coveredSec };
  paintCoverage();
  // The summary is here (a sign-in brought the account's saved copy, or the
  // popup made it): a press still waiting on the price has nothing left to do.
  clearPricePending();
  setIdleNote('');
  // Said only for the reply that reopened a video paid for earlier; runAnalysis
  // turns it on after this.
  const extra = document.getElementById('yt-sum-saved-extra');
  if (extra) extra.hidden = true;
  showState('result');
  paintSummaryPanel();
  selectTab('summary');
}

let lastSummary = null;
let lastChapters = [];
let lastClips = [];
// Which video the three above belong to. After a navigation they briefly
// describe the previous video, and without this the footer would copy, export
// and hand off that content under the new video's title and link.
let lastVideoId = null;
let activeTab = 'summary';

// Each part of the result as plain text, or '' when this video has none.
const SECTIONS = {
  summary: () => (lastSummary ? formatSummaryText(lastSummary) : ''),
  chapters: () => (lastChapters.length ? formatChaptersText(lastChapters) : ''),
  clips: () => (lastClips.length ? formatClipsText(lastClips) : ''),
};
const COPIED = { summary: 'Summary copied', chapters: 'Chapters copied', clips: 'Clips copied' };

const resultOnScreen = () => Boolean(getVideoId()) && getVideoId() === lastVideoId;

// Copy acts on whichever tab is open. It used to take the summary whatever
// was on screen, so on Clips it sat beside each clip's own Copy and quietly
// handed over something else entirely. null when the open tab is empty.
function currentView() {
  if (!resultOnScreen()) return null;
  const body = SECTIONS[activeTab]?.();
  return body ? { label: activeTab, body } : null;
}

// What a copy or a file opens with: how much of the video it covers, then
// which video, so whoever it is pasted or sent to knows both.
function textHead() {
  const meta = getVideoMeta();
  const cover = coverageLabel();
  return `${cover ? `${cover}\n` : ''}${meta.title}\n${meta.url}\n\n`;
}

// Reads the panel that is actually on screen rather than the remembered
// state, so the footer does not linger over the paywall.
function paintFooter() {
  const footer = document.getElementById('yt-sum-footer');
  const result = document.getElementById('yt-sum-result');
  const any = resultOnScreen() && Boolean(lastSummary || lastChapters.length || lastClips.length);
  if (footer) footer.hidden = !result || result.hidden || !any;
  const copy = document.getElementById('yt-sum-copy');
  if (copy) copy.disabled = !currentView();
}

function copyCurrent() {
  const view = currentView();
  if (!view) return;
  // A clipboard write can be refused when the page is not focused, and saying
  // "Copied" when nothing was is worse than saying nothing. The flash names
  // what was taken, since that follows the open tab.
  navigator.clipboard.writeText(textHead() + view.body)
    .then(() => flash('yt-sum-copy', COPIED[view.label]))
    .catch(() => flash('yt-sum-copy', "Couldn't copy"));
}

// Keyed by element so a second click inside the window restores the real
// label instead of capturing the flashed one and keeping it for good.
const flashing = new WeakMap();

function flashEl(btn, text, ms = 1600) {
  if (!btn) return;
  const prev = flashing.get(btn);
  if (prev) { clearTimeout(prev.timer); btn.textContent = prev.original; }
  const original = btn.textContent;
  btn.textContent = text;
  btn.classList.add('yt-sum-flash');
  const timer = setTimeout(() => {
    btn.textContent = original;
    btn.classList.remove('yt-sum-flash');
    flashing.delete(btn);
  }, ms);
  flashing.set(btn, { timer, original });
}

function flash(id, text) {
  flashEl(document.getElementById(id), text);
}

// One plain-text file with everything this video has: a file per tab left two
// or three files per lecture, and ".md" meant nothing to most people. Markdown
// stays available through the popup's folder setting.
function downloadAll() {
  if (!resultOnScreen()) return;
  const parts = Object.values(SECTIONS).map(part => part()).filter(Boolean);
  if (!parts.length) return;
  const meta = getVideoMeta();
  const blob = new Blob([`${textHead()}${parts.join('\n\n')}\n`], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${slug(meta.title) || meta.videoId}.txt`;
  a.click();
  URL.revokeObjectURL(url);
  flashEl(document.getElementById('yt-sum-download'), 'Saved to Downloads', 2400);
}

// Keeps letters and digits in any script: stripping to [a-z0-9] turned a
// Hindi title into the empty string, so the file was named after an opaque
// video id instead of the video.
function slug(s) {
  return (s || '').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60);
}

// An assistant told "I just watched this" answers as if it had, and makes up
// what one tab's notes leave out. So it gets the summary and the timestamped
// chapters, whichever tab is open, and is told they are notes.
const AI_ASK = "These are notes on a YouTube video, not its transcript. Use them to help me, and say when something isn't covered.";

function aiMessage() {
  if (!resultOnScreen()) return null;
  let parts = [SECTIONS.summary(), SECTIONS.chapters()].filter(Boolean);
  // An older saved result can hold clips alone; they are still notes.
  if (!parts.length) parts = [SECTIONS.clips()].filter(Boolean);
  if (!parts.length) return null;
  const meta = getVideoMeta();
  const cover = coverageLabel();
  return `${cover ? `${cover}\n` : ''}${AI_ASK}\n\n${meta.title}\n${meta.url}\n\n${parts.join('\n\n')}`;
}

function openInAI(ai) {
  const message = aiMessage();
  if (!message) return;
  // Claude and ChatGPT read the prompt out of the URL. Gemini has no such
  // parameter (it ignores ?q= and opens an empty box), so for it the text
  // always goes to the clipboard. Devanagari costs nine characters per letter
  // once encoded, and a summary with its chapters often passes this limit;
  // past it the request is dropped somewhere in the browser with nothing
  // said, so it goes to the clipboard too, which has no such ceiling.
  const q = encodeURIComponent(message);
  if (ai === 'gemini' || q.length > 7000) return handOverByClipboard(ai, message);
  const urls = {
    claude: `https://claude.ai/new?q=${q}`,
    chatgpt: `https://chatgpt.com/?q=${q}`,
  };
  if (urls[ai]) openTab(urls[ai]);
}

// The assistant then opens with an empty box, which looks like a broken
// button unless something says to paste. The line under the buttons says it
// and stays until the next click, so it is still there for anyone who comes
// back to look. Chrome checks focus when the write is performed, not when it
// is asked for, so the tab waits for the write; and a moment more, so the
// line is read before the assistant takes the screen. The tab is opened from
// the service worker rather than window.open, which no longer has a gesture
// to spend by then.
const HANDOVER_DELAY_MS = 1200;
const PASTE_KEYS = /mac/i.test(navigator.userAgentData?.platform || navigator.platform || '') ? '⌘V' : 'Ctrl+V';

function handOverByClipboard(ai, message) {
  navigator.clipboard.writeText(message).then(
    () => {
      flashOpenBtn(ai, 'Copied');
      setPasteHint(`Copied. Paste into the chat with ${PASTE_KEYS}.`);
      setTimeout(() => openTab(BARE_URLS[ai]), HANDOVER_DELAY_MS);
    },
    () => flashOpenBtn(ai, "Couldn't copy"),
  );
}

function setPasteHint(text) {
  const el = document.getElementById('yt-sum-paste-hint');
  if (!el) return;
  el.textContent = text;
  el.hidden = !text;
}

function openTab(url) {
  chrome.runtime.sendMessage({ type: 'OPEN_TAB', url }).catch(() => {
    window.open(url, '_blank', 'noopener');
  });
}

const BARE_URLS = {
  claude: 'https://claude.ai/new',
  gemini: 'https://gemini.google.com/app',
  chatgpt: 'https://chatgpt.com/',
};

function flashOpenBtn(ai, text) {
  flashEl(document.querySelector(`.yt-sum-open-btn[data-ai="${ai}"]`), text, 2400);
}

// The error screen carries the same button when trying later can work.
const SAVE_BUTTONS = [['yt-sum-save', 'yt-sum-save-label'], ['yt-sum-error-save', 'yt-sum-error-save-label']];

async function refreshSaveState() {
  const videoId = getVideoId();
  if (!videoId || !document.getElementById('yt-sum-save')) return;
  const queued = await isQueued(videoId);
  for (const [btnId, labelId] of SAVE_BUTTONS) {
    document.getElementById(btnId)?.classList.toggle('is-saved', queued);
    setText(labelId, queued ? 'Saved for later' : 'Save for later');
  }
}

// Queues the URL only, no AI call, so it costs the user nothing from their
// quota. The note under the button says where the video went and leads there,
// and a press that un-saves says so, so a misclick never quietly loses one.
async function toggleSaveForLater() {
  const meta = getVideoMeta();
  if (!meta.videoId) return;
  const saved = !(await isQueued(meta.videoId));
  // The length goes with it, so the popup can price a batch of saved videos.
  if (saved) await addToQueue({ ...meta, durationSec: videoDuration() });
  else await removeFromQueue(meta.videoId);
  refreshSaveState();
  paintSavedNote(saved);
}

// Under the Save button on the idle view and on the error screen. The saved
// list lives in this browser only, so the note says so rather than leaving
// "follows your account" to be assumed.
const SAVED_NOTES = ['yt-sum-idle-note', 'yt-sum-error-note'];
let savedNoteOn = false;

function paintSavedNote(saved) {
  for (const id of SAVED_NOTES) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.textContent = saved ? 'Saved on this computer · ' : 'Removed from saved videos';
    if (saved) el.append(libraryLink());
    el.hidden = false;
  }
  savedNoteOn = true;
}

// The note spoke of one account's saved list; any other note the idle line
// was given since is left alone.
function clearSavedNote() {
  if (!savedNoteOn) return;
  savedNoteOn = false;
  for (const id of SAVED_NOTES) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }
}

function libraryLink() {
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'yt-sum-link';
  link.textContent = 'Open library';
  link.addEventListener('click', openLibrary);
  return link;
}

// The toolbar icon is often hidden under Chrome's puzzle piece, and a page
// cannot open the toolbar popup itself, so the background opens the library
// (the popup's own page) in a tab.
function openLibrary() {
  chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS' }).catch(() => {});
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
  activeTab = name;
  document.querySelectorAll('.yt-sum-tab').forEach(t => {
    t.classList.toggle('is-active', t.dataset.tab === name);
  });
  document.querySelectorAll('.yt-sum-panel').forEach(p => {
    p.hidden = p.id !== `yt-sum-panel-${name}`;
  });
  paintFooter();
}

function setAnalysisState(kind, state) {
  const map = { idle: `yt-sum-${kind}-idle`, loading: `yt-sum-${kind}-loading`, list: `yt-sum-${kind}-list`, error: `yt-sum-${kind}-error` };
  for (const [key, id] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (el) el.hidden = key !== state;
  }
}

function seekTo(sec) {
  // The first <video> in document order is not reliably the player: hover
  // previews in the related column and the miniplayer can come before it.
  const video = document.querySelector('#movie_player video') || document.querySelector('video');
  if (video) {
    video.currentTime = sec;
    video.play?.();
  }
}

function renderChapters(chapters) {
  const list = document.getElementById('yt-sum-chapters-list');
  list.textContent = '';
  if (!chapters.length) {
    setText('yt-sum-chapters-error', 'No chapters found.');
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

// Reading the replay graph means scanning a multi-megabyte script on the main
// thread, and two callers want it for the same video, so it is kept per video
// id. An empty result is not kept: the graph can be painted late.
let hotspotCache = { videoId: null, spans: [] };

async function collectHotspots() {
  const videoId = getVideoId();
  if (videoId && hotspotCache.videoId === videoId && hotspotCache.spans.length) return hotspotCache.spans;
  try {
    const { getHeatmap, findPeaks } = await import('./lib/heatmap.js');
    const heatmap = await getHeatmap();
    const spans = heatmap ? findPeaks(heatmap, 5) : [];
    if (videoId && spans.length) hotspotCache = { videoId, spans };
    return spans;
  } catch {
    return [];
  }
}

function renderClips(clips) {
  const list = document.getElementById('yt-sum-clips-list');
  list.textContent = '';
  if (!clips.length) {
    setText('yt-sum-clips-error', 'No standalone clips found.');
    const err = document.getElementById('yt-sum-clips-error');
    if (err) err.title = 'The ideas here lean on earlier context.';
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
    score.title = 'Clip strength, out of 100';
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
    // Named for its scope: the footer's Copy takes the whole tab, and with
    // both reading "Copy" on this tab there was nothing to tell them apart.
    copy.textContent = 'Copy this clip';
    copy.addEventListener('click', () => {
      const meta = getVideoMeta();
      // Briefs get pasted together into one editing doc, so each needs to say
      // which video it came from.
      const brief = `${meta.title}\n${meta.url}\n\n${fmtTime(c.startSec)} – ${fmtTime(c.endSec)}\n\nHook: ${c.hook}\n\nCaption: ${c.caption}\n\nWhy: ${c.why}`;
      navigator.clipboard.writeText(brief).then(
        () => flashEl(copy, 'Copied'),
        () => flashEl(copy, "Couldn't copy"),
      );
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
  const videoId = getVideoId();
  collectHotspots().then(peaks => {
    // The heatmap fetch can outlive a navigation; the note is per video.
    if (!note || getVideoId() !== videoId) return;
    note.hidden = !peaks.length;
    if (!peaks.length) return;
    note.textContent = `${peaks.length} most-replayed moment${peaks.length > 1 ? 's' : ''}`;
  });
}

// The length is often unknown when the panel first paints, so the cost line
// is repainted once the player has loaded the video's metadata. The mark holds
// this copy's token: an orphaned copy's '1' left the fresh copy unhooked.
function watchDuration(attempt = 0) {
  const v = document.querySelector('#movie_player video') || document.querySelector('video');
  if (!v) {
    // The player element can arrive after the panel does; without a retry the
    // cost line would promise "1–2 videos" for the whole visit.
    if (attempt < 20) setTimeout(() => watchDuration(attempt + 1), 500);
    return;
  }
  if (v.dataset.rcWatched !== COPY_TOKEN) {
    v.dataset.rcWatched = COPY_TOKEN;
    v.addEventListener('durationchange', () => paintCost());
    paintCost();
  }
  watchAds();
}

// The end of an ad need not change the length the <video> reports (the real
// video may have loaded under it), so the player's ad-showing class is watched
// too: the price appears as the ad ends, and a press waiting for it goes on
// once that length holds (steadyLength).
function watchAds() {
  const player = document.querySelector('#movie_player');
  if (!player || player.dataset.rcAds === COPY_TOKEN) return;
  player.dataset.rcAds = COPY_TOKEN;
  let was = player.classList.contains('ad-showing');
  const obs = new MutationObserver(() => {
    if (!chrome.runtime?.id) return obs.disconnect();
    const now = player.classList.contains('ad-showing');
    if (now === was) return;
    was = now;
    paintCost();
  });
  obs.observe(player, { attributes: true, attributeFilter: ['class'] });
}

// The script now runs on every YouTube page, because moving from the home page
// to a video is an in-page navigation and Chrome never injects on those. Off a
// watch page the panel is simply hidden.
function setAway(away) {
  for (const id of [SIDEBAR_ID, 'yt-sum-reopen']) {
    document.getElementById(id)?.classList.toggle('yt-sum-away', away);
  }
}

async function init() {
  if (!isWatchPage()) return setAway(true);
  setAway(false);
  await ensureSidebar();
  if (!document.getElementById(SIDEBAR_ID)) return;
  watchDuration();
  refreshAccount();
  resetAnalysisPanels();
  refreshSaveState();
  reclaimTopSlot();
  watchLayout();
  watchForColumn();
}

// YouTube rebuilds the column across navigations and layout changes, which
// can detach the panel. It mutates its DOM constantly, so this is debounced,
// only runs once a panel exists, and stops once the panel is homed — an
// unthrottled subtree observer here is a real performance drag.
let remountTimer = null;
const columnWatcher = new MutationObserver(() => {
  if (remountTimer) return;
  remountTimer = setTimeout(() => {
    remountTimer = null;
    remountIfDetached();
    // Floating beside a column the layout hides counts as homed too: the
    // layout watcher moves it when the column is drawn again.
    const sidebar = document.getElementById(SIDEBAR_ID);
    const homed = sidebar && (sidebar.classList.contains('yt-sum-inline') || (layoutTarget && findColumn()));
    if (homed) columnWatcher.disconnect();
  }, 300);
});
function watchForColumn() {
  if (document.body) columnWatcher.observe(document.body, { childList: true, subtree: true });
}

function onNavigate() {
  // An extension update orphans the old copy of this script; it must go quiet.
  if (!chrome.runtime?.id) return;
  lastSummary = null;
  lastChapters = [];
  lastClips = [];
  lastVideoId = null;
  // A checkout being watched for belongs to the paywall that was just left,
  // and a press waiting for a price to the video it was made on.
  stopConfirming();
  clearPricePending();
  setIdleNote('');
  setPasteHint('');
  const f = document.getElementById('yt-sum-footer');
  if (f) f.hidden = true;
  hideNudge();
  if (!isWatchPage()) return setAway(true);
  const existing = document.getElementById(SIDEBAR_ID);
  if (!existing) return init();
  setAway(false);
  // Read before the view changes: a prompt the person put away with "Not now"
  // stays away on the next video.
  const promptUp = signInOpen();
  // Back on a video whose analysis is still running: its reply will land here.
  showState(analyzing.has(getVideoId()) ? 'loading' : 'idle');
  // Google's window outlives a navigation, so the prompt stays up over this
  // video's idle view. The resume still belongs to the video it was clicked on.
  if (signInWait && promptUp && !analyzing.has(getVideoId())) showState('signin');
  setBusy();
  paintCost();
  watchDuration();
  restoreFromLibrary();
  resetAnalysisPanels();
  refreshSaveState();
  remountIfDetached();
  watchLayout();
  watchForColumn();
  reclaimed = false;
  reclaimTopSlot();
}

// A second copy of this script can land on the same page: the install-time
// injection racing the normal one, or a fresh copy after an update. A live
// copy wins; an orphaned one (dead buttons, no extension behind it) is replaced.
function alreadyRunning() {
  try { return typeof window.__roughcutAlive === 'function' && window.__roughcutAlive(); } catch { return false; }
}

if (!alreadyRunning()) {
  window.__roughcutAlive = () => Boolean(chrome.runtime?.id);
  // A previous copy's panel is removed here, so no reference to it survives.
  panelEl = null;
  for (const id of [SIDEBAR_ID, 'yt-sum-reopen']) document.getElementById(id)?.remove();
  document.addEventListener('yt-navigate-finish', onNavigate);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenSince = Date.now();
      return;
    }
    // The wait for a payment does not poll while this tab is hidden, and
    // Chrome may have frozen it, so the time away does not use it up.
    if (hiddenSince && confirmTimer !== null) confirmUntil += Date.now() - hiddenSince;
    hiddenSince = 0;
    if (!chrome.runtime?.id || !document.getElementById(SIDEBAR_ID)) return;
    // Back from Dodo's tab: a payment being waited for is checked now, not on
    // the next tick. One that already ran out is looked for too, past the
    // usual throttle, so a payment made meanwhile still says so.
    if (confirmTimer !== null) return checkPayment();
    if (document.getElementById('yt-sum-upgrade')?.classList.contains('is-stalled')) lastAccountRefresh = 0;
    refreshAccount();
  });
  // A summary of this video made elsewhere — the popup's queue, or another
  // tab — lands in the library, not in this panel. Paint it the moment it
  // does, and refresh the cost line that run just changed.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !chrome.runtime?.id || !document.getElementById(SIDEBAR_ID)) return;
    // Every reply from the server rewrites the stored balance, whichever tab
    // or popup asked. Without this, a tab showed "3 of 3 free" after the popup
    // had spent two, and a paywall stayed up after a refund made a video free.
    if (changes.account?.newValue) applyAccount(changes.account.newValue);
    // A video paid for on another computer, or just now in another tab:
    // its button turns to "Open summary".
    if (changes.owned_videos) paintCost();
    // api.js keeps the session token under 'session'. It is written after the
    // account says signed in, so its arrival is when a sign-in made in the
    // popup or another tab can close this panel's prompt.
    if (changes.session?.newValue) settleSignIn();
    // A sign-in, sign-out or switch of account: the panel shows that
    // account's own copy of this video, if it has one (see owner.js).
    if (changes.account || changes.session) followOwner();
    // The queue entry goes a beat after the summary arrives, so "Saved" is
    // refreshed on its own change rather than once alongside the summary.
    // Each account's queue and library live under their own keys.
    if (Object.keys(changes).some(k => k.startsWith('queue:'))) refreshSaveState();
    const libKey = Object.keys(changes).find(k => k.startsWith('library:'));
    if (!libKey) return;
    const change = changes[libKey];
    currentOwner().then((owner) => {
      if (libKey !== keyFor('library', owner)) return;
      const videoId = getVideoId();
      if (!videoId || analyzing.has(videoId)) return;
      const now = change.newValue?.[videoId], before = change.oldValue?.[videoId];
      if (!now || now.savedAt === before?.savedAt) return;
      // Someone who opened the plans on purpose keeps them; the result is there
      // when they return. A paywall raised by a refusal is replaced — the video
      // they were refused now exists.
      const up = document.getElementById('yt-sum-upgrade');
      if (up && !up.hidden && paywall.kind === 'MORE') return;
      restoreFromLibrary();
      refreshSaveState();
    }).catch(() => {});
  });
  followOwner();
  init();
}
