// The customer journeys the UX review changed, checked in the real panel and
// popup. Run: node tools/local-test/journeys.js
//
// YouTube itself is never loaded: each watch page is a stand-in served by the
// test (request interception), with a player whose length and ad the test
// sets, and Chrome resolves no host but localhost. The folder export is
// checked first, in Node, with a stand-in folder, since a folder picker
// cannot be driven headless.
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const kit = require('./kit');

const REPO = path.resolve(__dirname, '../..');
const PORT = 8852;
const SHOTS = path.join(kit.OUT, 'shots');
const DL = path.join(kit.OUT, 'downloads');
fs.mkdirSync(SHOTS, { recursive: true });
const results = [];
const check = (id, pass, detail) => { results.push({ id, pass: Boolean(pass) }); console.log(pass ? 'PASS' : 'FAIL', id, detail === undefined ? '' : JSON.stringify(detail)); };
const b64u = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const mint = (uid) => `${b64u(JSON.stringify({ uid, email: `${uid}@example.com`, exp: Math.floor(Date.now() / 1000) + 3600 }))}.local-test`;
const clock = (sec) => {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
};
// A time of day as the extension writes it, in any locale Chrome picks.
const TIME = String.raw`\d{1,2}[:.]\d{2}(\s?[APap]\.?[Mm]\.?)?`;

// ── The folder export, in Node ──────────────────────────────────────────────
// A folder as the File System Access API presents it: a missing name throws
// NotFoundError, a subfolder of that name TypeMismatchError. Every completed
// write is counted, so a rewrite cannot go unseen.
function fakeFolder() {
  const files = new Map();
  const folders = new Set();
  const named = (name, message) => Object.assign(new Error(message), { name });
  const dir = {
    files, folders, writes: 0,
    async getFileHandle(name, { create = false } = {}) {
      if (folders.has(name)) throw named('TypeMismatchError', 'a folder has that name');
      if (!files.has(name)) {
        if (!create) throw named('NotFoundError', 'no such file');
        files.set(name, { text: '', writes: 0 });
      }
      const f = files.get(name);
      return {
        async createWritable() {
          let buf = '';
          return { async write(s) { buf += s; }, async close() { f.text = buf; f.writes++; dir.writes++; } };
        },
      };
    },
  };
  return dir;
}

async function vaultChecks() {
  // vault.js is an ES module that reads chrome.storage; bundled as one file
  // and given an in-memory storage, it runs in Node as it does in the popup.
  const out = path.join(kit.OUT, 'vault-under-test.mjs');
  require('esbuild').buildSync({ entryPoints: [path.join(REPO, 'src/lib/vault.js')], bundle: true, format: 'esm', outfile: out, logLevel: 'silent' });
  const store = {};
  globalThis.chrome = { storage: { local: {
    async get(keys) {
      const list = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
      return Object.fromEntries(list.filter(k => k in store).map(k => [k, structuredClone(store[k])]));
    },
    async set(obj) { for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v); },
    async remove(keys) { for (const k of [].concat(keys)) delete store[k]; },
  } } };
  const vault = await import(pathToFileURL(out).href);
  const signIn = (uid) => Object.assign(store, { session: mint(uid), account: { signedIn: true, email: `${uid}@example.com` } });
  const entry = (id, title, withSummary = true) => ({
    videoId: id, title, channel: 'Channel', url: `https://www.youtube.com/watch?v=${id}`, savedAt: Date.now(),
    ...(withSummary ? { summary: { takeaways: [`A point of ${title}`], fullSummary: `Summary of ${title}.` } } : {}),
    chapters: [], clips: [],
  });
  const name = (e) => vault.fileNameFor(e);

  signIn('vaultA');
  const dir = fakeFolder();
  const e1 = entry('vaultVid001', 'First lecture');
  const e2 = entry('vaultVid002', 'Second lecture');
  const empty = entry('vaultVid003', 'Nothing yet', false);
  let r = await vault.syncAll(dir, [e1, e2, empty]);
  check('V1 the first export writes one file per summary', r.written === 2 && r.total === 2 && dir.files.get(name(e1))?.writes === 1 && !dir.files.has(name(empty)), r);

  // She adds her own notes to one file and deletes the other.
  dir.files.get(name(e1)).text += '\n\nMy own notes.';
  dir.files.delete(name(e2));
  const before = dir.writes;
  r = await vault.syncAll(dir, [e1, e2]);
  check('V2 opening again rewrites nothing: her notes stay', r.written === 0 && dir.files.get(name(e1)).text.endsWith('My own notes.') && dir.writes === before, r);
  check('V3 a file she deleted is not brought back', !dir.files.has(name(e2)));

  // A file of that name from an older export, and a subfolder of that name.
  const e4 = entry('vaultVid004', 'Exported before');
  dir.files.set(name(e4), { text: 'older export, edited', writes: 0 });
  const e5 = entry('vaultVid005', 'Moved into a folder');
  dir.folders.add(name(e5));
  r = await vault.syncAll(dir, [e1, e2, e4, e5]);
  check('V4 a file already in the folder is left as it is', r.written === 0 && r.failed === 0 && dir.files.get(name(e4)).text === 'older export, edited', r);
  check('V5 and is remembered, so it is never looked at again', Boolean(store['vault_written:u:vaultA']?.vaultVid004));

  const e6 = entry('vaultVid006', 'A new summary');
  r = await vault.syncAll(dir, [e6, e1, e2, e4, e5]);
  check('V6 only the new summary is written ("1 new file")', r.written === 1 && dir.files.get(name(e6))?.writes === 1, r);

  // The open and a press of Export all at the same moment.
  const e7 = entry('vaultVid007', 'Raced');
  await Promise.all([vault.syncAll(dir, [e7]), vault.syncAll(dir, [e7])]);
  check('V7 two exports at once still write a file once', dir.files.get(name(e7))?.writes === 1);

  // Another account on this browser keeps its own record and folder.
  signIn('vaultB');
  const dirB = fakeFolder();
  r = await vault.syncAll(dirB, [e1]);
  check('V8 another account\'s export is its own', r.written === 1 && dirB.files.has(name(e1)), r);
  delete globalThis.chrome;
  fs.rmSync(out, { force: true });
}

// ── A stand-in YouTube watch page ───────────────────────────────────────────
// The content script reads the length from the player's clock when the
// <video> has none, and an ad from #movie_player's ad-showing class, so both
// are the test's to set.
const videos = new Map();
const video = (id, title, sec, { ad = false } = {}) => { videos.set(id, { title, sec, ad }); return id; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
function watchHtml(id) {
  const v = videos.get(id) || { title: `Video ${id}`, sec: 600, ad: false };
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(v.title)} - YouTube</title><style>
    body{margin:0;background:#0f0f0f;color:#f1f1f1;font-family:Roboto,Arial,sans-serif}
    ytd-watch-flexy{display:flex;gap:24px;padding:24px}
    #primary{flex:1;min-width:0}
    #movie_player{position:relative;aspect-ratio:16/9;background:#000;border-radius:12px;overflow:hidden}
    #movie_player video{width:100%;height:100%}
    .ytp-time-duration{position:absolute;right:12px;bottom:10px;font-size:13px;color:#ddd}
    .ad-badge{display:none;position:absolute;left:12px;bottom:10px;background:#fc0;color:#000;font-size:12px;padding:2px 6px;border-radius:3px}
    .ad-showing .ad-badge{display:block}
    h1{font-size:20px;margin:12px 0 4px} #channel-name a{color:#aaa;font-size:14px}
    #secondary{width:402px;flex:none}
  </style></head><body><ytd-app><ytd-watch-flexy is-two-columns_>
    <div id="primary">
      <div id="movie_player" class="html5-video-player${v.ad ? ' ad-showing' : ''}"><video></video><span class="ad-badge">Ad</span><span class="ytp-time-duration">${v.ad ? '0:15' : v.sec ? clock(v.sec) : ''}</span></div>
      <ytd-watch-metadata><h1 class="ytd-watch-metadata"><yt-formatted-string>${esc(v.title)}</yt-formatted-string></h1>
      <div id="owner"><div id="channel-name"><a>Test channel</a></div></div></ytd-watch-metadata>
    </div>
    <div id="secondary"><div id="secondary-inner"></div></div>
  </ytd-watch-flexy></ytd-app></body></html>`;
}

let server, browser, page;

// A plain tile for every thumbnail, so the popup's screenshots show rows
// rather than broken images.
const THUMB = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#26302c"/></svg>';

async function serveYouTube(p) {
  await p.setRequestInterception(true);
  p.on('request', (r) => {
    let u;
    try { u = new URL(r.url()); } catch { return r.abort(); }
    if (!/^https?:$/.test(u.protocol)) return r.continue();
    if (u.hostname === 'www.youtube.com' && u.pathname === '/watch') {
      return r.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: watchHtml(u.searchParams.get('v')) });
    }
    if (u.hostname.endsWith('ytimg.com')) return r.respond({ status: 200, contentType: 'image/svg+xml', body: THUMB });
    if (u.hostname === 'localhost') return r.continue();
    return r.abort();
  });
}

async function openVideo(id) {
  await page.goto(`https://www.youtube.com/watch?v=${id}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#yt-summarizer-sidebar', { timeout: 20000 });
  await kit.sleep(1500);
}

// The ad ends and the player shows the video's own length.
const endAd = (sec) => page.evaluate((label) => {
  const player = document.querySelector('#movie_player');
  player.querySelector('.ytp-time-duration').textContent = label;
  player.classList.remove('ad-showing');
  player.querySelector('video').dispatchEvent(new Event('durationchange'));
}, clock(sec));

const panel = () => page.evaluate(() => {
  const vis = (id) => { const e = document.getElementById(id); return Boolean(e && !e.hidden && e.getClientRects().length > 0); };
  const txt = (id) => (document.getElementById(id)?.textContent || '').replace(/\s+/g, ' ').trim();
  const usage = [...(document.getElementById('yt-sum-usage')?.children || [])].map(c => c.textContent.replace(/\s+/g, ' ').trim());
  return {
    state: ['idle', 'loading', 'result', 'error', 'upgrade', 'signin'].find(s => vis('yt-sum-' + s)) || null,
    btn: txt('yt-sum-btn'), price: usage[0] || '', balance: usage[1] || '',
    note: vis('yt-sum-idle-note') ? txt('yt-sum-idle-note') : '',
    errorTitle: txt('yt-sum-error-title'), errorMsg: txt('yt-sum-error-msg'),
    retry: vis('yt-sum-retry'), save: vis('yt-sum-error-save'),
  };
});
const waitPanel = (fn, ms = 15000) => kit.waitFor(async () => fn(await panel()), ms);
const press = () => page.click('#yt-sum-btn');

async function useAccount(uid) {
  await kit.setStorage(browser, {
    session: mint(uid), owned_videos: [],
    account: { free: 5, freeLimit: 5, signedIn: true, email: `${uid}@example.com`, linked: false, paid: null },
  });
  await kit.sleep(600);
}
const calls = async (uid, id) => (await kit.control(PORT, '/test/calls')).filter(c => c.uid === uid && (!id || c.videoId === id));
const freeOf = async (uid) => ((await kit.control(PORT, '/test/state'))[uid] || {}).free;
const charged = (list) => list.reduce((n, c) => n + (c.charged || 0), 0);

async function clipboard(p) {
  await p.bringToFront();
  return p.evaluate(() => navigator.clipboard.readText()).catch(() => null);
}
async function downloaded(ms = 8000) {
  let names = [];
  await kit.waitFor(async () => {
    names = fs.readdirSync(DL).filter(n => !n.endsWith('.crdownload'));
    return names.length > 0;
  }, ms);
  await kit.sleep(500);
  names = fs.readdirSync(DL).filter(n => !n.endsWith('.crdownload'));
  return names.map(n => ({ name: n, text: fs.readFileSync(path.join(DL, n), 'utf8') }));
}
const clearDownloads = () => { fs.rmSync(DL, { recursive: true, force: true }); fs.mkdirSync(DL, { recursive: true }); };

// ── The popup ───────────────────────────────────────────────────────────────
// As kit.openPopup, with the stand-in thumbnails.
async function popup(hash = '') {
  const p = await browser.newPage();
  await p.setViewport({ width: 400, height: 600 });
  await serveYouTube(p);
  await p.goto(`chrome-extension://${browser.__id}/popup.html${hash ? '#' + hash : ''}`);
  await kit.sleep(2400);
  return p;
}
const rows = (p) => p.evaluate(() => [...document.querySelectorAll('#library-list .row')].map(r => ({
  title: r.querySelector('.row-title')?.textContent || '',
  pts: r.querySelector('.row-pts')?.textContent || '',
  overview: r.classList.contains('is-overview'),
  queued: r.classList.contains('is-queued'),
  ticked: r.classList.contains('is-selected'),
})));
const tick = (p, title) => p.evaluate((t) => {
  const row = [...document.querySelectorAll('#library-list .row')].find(r => r.querySelector('.row-title')?.textContent === t);
  row?.querySelector('.row-check')?.click();
  return Boolean(row);
}, title);
// What the selection bar offers: the action buttons on screen, any button
// on screen that is greyed out, and its two info lines.
const bar = (p) => p.evaluate(() => {
  const shown = (b) => !b.hidden && b.getClientRects().length > 0 && getComputedStyle(b).visibility !== 'hidden'
    && !b.closest('[hidden]');
  const buttons = [...document.querySelectorAll('#select-bar button')].filter(shown);
  return {
    count: document.getElementById('select-count')?.textContent || '',
    acts: buttons.filter(b => b.id !== 'select-clear').map(b => b.textContent.trim()),
    greyed: buttons.filter(b => b.disabled).map(b => b.textContent.trim()),
    status: document.getElementById('select-status')?.textContent || '',
    note: document.getElementById('select-note')?.textContent || '',
  };
});
const libEntry = (id, title) => ({
  videoId: id, title, channel: 'Channel', thumbnail: '', url: `https://www.youtube.com/watch?v=${id}`,
  summary: { takeaways: [`A point of ${title}`], fullSummary: `Summary of ${title}.` },
  chapters: [{ startSec: 0, title: 'Start', detail: '' }], clips: [], savedAt: Date.now(),
});
const queueEntry = (id, title, sec, ago = 0) => ({
  videoId: id, title, channel: 'Channel', thumbnail: '', url: `https://www.youtube.com/watch?v=${id}`,
  collectionId: null, durationSec: sec, addedAt: Date.now() - ago,
});
const badge = async () => (await kit.worker(browser)).evaluate(() => chrome.action.getBadgeText({}));

(async () => {
  try {
    await vaultChecks();
  } catch (err) {
    check('VAULT', false, String(err && err.stack).slice(0, 600));
  }

  server = kit.startServer(PORT);
  await kit.sleep(800);
  try {
    browser = await kit.launch({ port: PORT, args: ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost'] });
    page = (await browser.pages())[0] || await browser.newPage();
    await serveYouTube(page);
    clearDownloads();
    const cdp = await browser.target().createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL });
    const ctx = browser.defaultBrowserContext();
    for (const origin of ['https://www.youtube.com', `chrome-extension://${browser.__id}`]) {
      await ctx.overridePermissions(origin, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']).catch(() => {});
    }

    // ── A price is on screen before anything is charged ──
    await kit.control(PORT, '/test/credits?uid=pricer&free=20');
    await useAccount('pricer');
    const long = video('jrnAdLong01', 'A long lecture', 4320, { ad: true });
    await kit.control(PORT, `/test/length?id=${long}&sec=4320`);
    await openVideo(long);
    let v = await panel();
    check('P1 during an ad the line says when the price will show', v.price === 'Price shows when the ad ends', v);
    await page.screenshot({ path: path.join(SHOTS, 'journey-1-price-during-ad.png') });
    await press();
    await kit.sleep(2500);
    v = await panel();
    check('P2 a press during the ad waits and charges nothing', v.note === 'Waiting for the ad to end to show the price.' && (await calls('pricer', long)).length === 0, v);
    await endAd(4320);
    await waitPanel(x => /again/.test(x.note), 8000);
    v = await panel();
    check('P3 once the length is known a 3-credit video asks for a second press', v.note === 'Press Summarize again to use 3 credits.' && v.price === '1:12:00 video · 3 credits'
      && (await calls('pricer', long)).length === 0 && await freeOf('pricer') === 20, v);
    await page.screenshot({ path: path.join(SHOTS, 'journey-2-second-press.png') });
    await press();
    await waitPanel(x => x.state === 'result');
    let c = await calls('pricer', long);
    check('P4 the second press is charged the price that was shown', c.length === 1 && c[0].charged === 3 && c[0].priced === 3, c);

    const short = video('jrnAdShort1', 'A short talk', 600, { ad: true });
    await openVideo(short);
    await press();
    await kit.sleep(2000);
    const early = (await calls('pricer', short)).length;
    await endAd(600);
    await waitPanel(x => x.state === 'result', 15000);
    c = await calls('pricer', short);
    check('P5 a 1-credit video pressed during an ad goes on once its price shows, not before', early === 0 && c.length === 1 && c[0].charged === 1 && c[0].priced === 1, { early, c });

    // The player says 10:00, the server measures 50:00.
    const measured = video('jrnMeasure1', 'Player says less', 600);
    await kit.control(PORT, `/test/length?id=${measured}&sec=3000`);
    await openVideo(measured);
    const freeBefore = await freeOf('pricer');
    await press();
    await waitPanel(x => /again/.test(x.note), 10000);
    v = await panel();
    check('P6 a video the server prices higher is refused, shown at its price and waits', v.note === 'Press Summarize again to use 2 credits.' && /2 credits$/.test(v.price)
      && await freeOf('pricer') === freeBefore, v);
    await press();
    await waitPanel(x => x.state === 'result');
    check('P7 and the press made at that price is charged it', await freeOf('pricer') === freeBefore - 2);

    // ── Copy follows the open tab; Download saves one file ──
    await page.click('.yt-sum-tab[data-tab="chapters"]');
    await kit.sleep(300);
    await page.bringToFront();
    await page.click('#yt-sum-copy');
    await kit.sleep(400);
    let flash = await page.evaluate(() => document.getElementById('yt-sum-copy').textContent);
    let clip = await clipboard(page);
    check('C1 Copy on Chapters copies the chapters', flash === 'Chapters copied' && /CHAPTERS/.test(clip || '') && !/KEY TAKEAWAYS/.test(clip || '') && (clip || '').startsWith('Player says less\n'), { flash, clip: (clip || '').slice(0, 80) });
    await page.click('.yt-sum-tab[data-tab="summary"]');
    await kit.sleep(1800);
    await page.click('#yt-sum-copy');
    await kit.sleep(400);
    flash = await page.evaluate(() => document.getElementById('yt-sum-copy').textContent);
    clip = await clipboard(page);
    check('C2 Copy on Summary copies the summary', flash === 'Summary copied' && /KEY TAKEAWAYS/.test(clip || '') && !/CHAPTERS/.test(clip || ''), { flash, clip: (clip || '').slice(0, 80) });
    // Read once "Summary copied" has gone back to the button's own label.
    await kit.sleep(1800);
    const footer = await page.evaluate(() => [...document.querySelectorAll('#yt-sum-actions button')].map(b => b.textContent.trim()));
    check('C3 the panel offers Copy and Download, no .txt or .md', JSON.stringify(footer) === '["Copy","Download"]', footer);
    clearDownloads();
    await page.click('#yt-sum-download');
    let files = await downloaded();
    check('C4 Download saves one file with summary, chapters and clips', files.length === 1 && files[0].name === 'player-says-less.txt'
      && ['KEY TAKEAWAYS', 'CHAPTERS', 'CLIP MOMENTS'].every(h => files[0].text.includes(h)), files.map(f => f.name));
    await page.screenshot({ path: path.join(SHOTS, 'journey-3-panel-copy-download.png') });

    let p = await popup();
    await p.evaluate(() => [...document.querySelectorAll('#library-list .row')].find(r => r.querySelector('.row-title')?.textContent === 'Player says less')?.click());
    await kit.sleep(700);
    await p.click('.d-tab[data-dtab="chapters"]');
    await kit.sleep(300);
    await p.bringToFront();
    await p.click('#detail-copy');
    await kit.sleep(400);
    flash = await p.evaluate(() => document.getElementById('detail-copy').textContent);
    clip = await clipboard(p);
    check('C5 in the library, Copy on Chapters copies the chapters', flash === 'Chapters copied' && /CHAPTERS/.test(clip || '') && !/KEY TAKEAWAYS/.test(clip || ''), { flash, clip: (clip || '').slice(0, 80) });
    clearDownloads();
    await p.click('#detail-download');
    files = await downloaded();
    check('C6 in the library, Download saves the same one file', files.length === 1 && ['KEY TAKEAWAYS', 'CHAPTERS', 'CLIP MOMENTS'].every(h => files[0].text.includes(h)), files.map(f => f.name));
    await p.screenshot({ path: path.join(SHOTS, 'journey-4-library-copy-download.png') });
    await p.close();

    // ── Roughcut's daily limit, and a video Google can't open ──
    await useAccount('daily');
    const capped = video('jrnDaily001', 'After the daily limit', 600);
    await kit.control(PORT, `/test/fail?id=${capped}&code=DAILY_LIMIT`);
    await openVideo(capped);
    await press();
    await waitPanel(x => x.state === 'error');
    v = await panel();
    const daily = new RegExp(`^Roughcut has reached today's free limit\\. Free summaries work again (at|tomorrow at) ${TIME}\\. No credits used\\.$`);
    check('E1 the daily limit says when free summaries work again', daily.test(v.errorMsg), v.errorMsg);
    check('E2 with no Try again, and Save for later instead', !v.retry && v.save, v);
    check('E3 and nothing was charged', await freeOf('daily') === 5);
    await page.screenshot({ path: path.join(SHOTS, 'journey-5-daily-limit.png') });
    await page.click('#yt-sum-error-save');
    await kit.sleep(800);
    check('E4 Save for later there keeps the video for later', Boolean(((await kit.storage(browser, 'queue:u:daily'))['queue:u:daily'] || {})[capped]));

    const closed = video('jrnPrivate1', 'Members only', 600);
    await kit.control(PORT, `/test/fail?id=${closed}&code=VIDEO_UNAVAILABLE`);
    await openVideo(closed);
    await press();
    await waitPanel(x => x.state === 'error');
    v = await panel();
    check('E5 a video Roughcut cannot open says why, and that nothing was used', v.errorMsg === "Roughcut can't open this video. Private and members-only videos can't be read. No credits used.", v.errorMsg);
    check('E6 with no Try again', !v.retry && !v.save, v);
    await page.screenshot({ path: path.join(SHOTS, 'journey-6-video-unavailable.png') });

    // ── Signing in from Summarize ──
    await kit.message(browser, { type: 'SIGN_OUT' });
    await kit.control(PORT, '/test/next-uid?uid=newbie');
    await kit.stubGoogle(browser);
    const fifty = video('jrnSignIn01', 'Fifty minutes', 3000);
    await kit.control(PORT, `/test/length?id=${fifty}&sec=3000`);
    await openVideo(fifty);
    v = await panel();
    check('S1 signed out, the price is on screen before the press', v.price === '50:00 video · 2 credits' && /free credits a month/.test(v.balance), v);
    await press();
    await waitPanel(x => /again/.test(x.note), 20000);
    v = await panel();
    check('S2 after sign-in a 2-credit video waits for a second press', v.state === 'idle' && v.note === 'Press Summarize again to use 2 credits.'
      && (await calls('newbie')).length === 0 && await freeOf('newbie') === 5, v);
    check('S3 and the line says whose credits these are', /^Signed in as newbie@example\.com · 5 credits left$/.test(v.balance), v.balance);
    await page.screenshot({ path: path.join(SHOTS, 'journey-7-after-sign-in.png') });
    await press();
    await waitPanel(x => x.state === 'result');
    c = await calls('newbie');
    check('S4 the second press is charged', c.length === 1 && c[0].charged === 2, c);

    await kit.message(browser, { type: 'SIGN_OUT' });
    await kit.control(PORT, '/test/next-uid?uid=newbie2');
    await kit.stubGoogle(browser);
    const ten = video('jrnSignIn02', 'Ten minutes', 600);
    await openVideo(ten);
    await press();
    await waitPanel(x => x.state === 'result', 20000);
    c = await calls('newbie2');
    check('S5 a 1-credit video priced on screen carries on by itself after sign-in', c.length === 1 && c[0].charged === 1, c);

    // ── The selection bar in the popup ──
    await kit.setStorage(browser, {
      'library:u:picker': { pickA000001: libEntry('pickA000001', 'Lecture one'), pickB000002: libEntry('pickB000002', 'Lecture two'), pickC000003: libEntry('pickC000003', 'Lecture three') },
      'queue:u:picker': { pickQ000004: queueEntry('pickQ000004', 'Saved talk', 600) },
    });
    await useAccount('picker');
    p = await popup();
    await tick(p, 'Lecture one');
    let b = await bar(p);
    check('T1 one summary ticked: no greyed buttons, and a hint instead', b.acts.length === 0 && b.greyed.length === 0 && b.note === 'Tick another summary to combine them into one overview', b);
    await tick(p, 'Lecture two');
    b = await bar(p);
    check('T2 two summaries: only Combine, with its price under it', JSON.stringify(b.acts) === '["Combine 2"]' && b.greyed.length === 0 && b.note === 'One overview of 2 videos · 1 credit', b);
    await p.screenshot({ path: path.join(SHOTS, 'journey-8-two-ticked.png') });
    await tick(p, 'Saved talk');
    b = await bar(p);
    check('T3 with a saved video too: only Summarize, priced', JSON.stringify(b.acts) === '["Summarize 1"]' && b.greyed.length === 0
      && b.note.startsWith('1 video · 1 credit · you have 5') && b.note.includes('untick saved videos to combine'), b);
    await tick(p, 'Saved talk');

    // ── Combine: the overview is kept, and the same videos reopen it free ──
    await p.click('#act-combine');
    await kit.waitFor(() => p.evaluate(() => !document.getElementById('synth-body').hidden), 15000);
    const synth = await p.evaluate(() => ({
      title: document.getElementById('synth-title').textContent,
      view: document.getElementById('view-name').textContent,
      text: document.getElementById('view-synthesis').textContent,
      sources: [...document.querySelectorAll('#synth-sources a')].map(a => [a.textContent, a.href]),
      buttons: [...document.querySelectorAll('#synth-actions button')].map(x => x.textContent.trim()),
    }));
    check('O1 Combine opens an overview, named Overview', synth.title === 'Overview of 2 videos' && synth.view === 'Overview' && !/synthesis/i.test(synth.text), { title: synth.title, view: synth.view });
    check('O2 with Copy, Download and the videos it came from', JSON.stringify(synth.buttons) === '["Copy","Download"]' && synth.sources.length === 2
      && synth.sources.every(([t, h]) => t && /^https:\/\/www\.youtube\.com\/watch\?v=/.test(h)), synth);
    check('O3 it cost 1 credit', await freeOf('picker') === 4 && (await calls('picker')).length === 1);
    const sent = ((await calls('picker'))[0] || {}).fields || [];
    check('O3b it sent only each video\'s title and summary text: no channel, no video ID', sent.length === 2
      && sent.every(f => JSON.stringify(f.entry) === '["summary","title"]' && JSON.stringify(f.summary) === '["fullSummary","takeaways"]'), sent);
    await p.screenshot({ path: path.join(SHOTS, 'journey-9-overview.png') });
    await p.click('#nav-back');
    await kit.sleep(600);
    let list = await rows(p);
    check('O4 back in the library, the overview is the top row', list[0]?.overview && list[0].title === 'Overview · 2 videos', list.slice(0, 2));
    await p.screenshot({ path: path.join(SHOTS, 'journey-10-overview-in-library.png') });
    await p.close();

    p = await popup();
    list = await rows(p);
    await p.evaluate(() => document.querySelector('#library-list .row.is-overview')?.click());
    await kit.sleep(600);
    const reopened = await p.evaluate(() => document.getElementById('app').dataset.view === 'synthesis' && document.getElementById('synth-title').textContent);
    check('O5 the overview is still listed next time, and opens', list[0]?.overview && reopened === 'Overview of 2 videos', { top: list[0], reopened });
    await p.click('#nav-back');
    await kit.sleep(400);
    await tick(p, 'Lecture two');
    await tick(p, 'Lecture one');
    b = await bar(p);
    await p.click('#act-combine');
    await kit.sleep(800);
    const again = await p.evaluate(() => document.getElementById('app').dataset.view);
    check('O6 the same videos ticked again open it for nothing', JSON.stringify(b.acts) === '["Open overview"]' && b.note === 'Combined before · no credits needed'
      && again === 'synthesis' && (await calls('picker')).length === 1 && await freeOf('picker') === 4, { b, again });
    await p.close();

    // ── A batch goes on with the popup closed ──
    const B1 = 'batchVid001', B2 = 'batchVid002', B3 = 'batchVid003';
    await kit.setStorage(browser, {
      'queue:u:batcher': {
        [B1]: queueEntry(B1, 'Batch one', 600, 0), [B2]: queueEntry(B2, 'Batch two', 600, 1000), [B3]: queueEntry(B3, 'Batch three', 600, 2000),
      },
    });
    for (const id of [B1, B2, B3]) await kit.control(PORT, `/test/length?id=${id}&sec=600`);
    await kit.control(PORT, `/test/fail?id=${B2}&code=VIDEO_UNAVAILABLE`);
    await kit.control(PORT, '/test/delay?ms=5000');
    await useAccount('batcher');
    p = await popup();
    for (const t of ['Batch one', 'Batch two', 'Batch three']) await tick(p, t);
    b = await bar(p);
    check('B1 the batch says its total before it starts', JSON.stringify(b.acts) === '["Summarize 3"]' && b.note === '3 videos · 3 credits · you have 5', b);
    await p.click('#act-summarize');
    await kit.waitFor(async () => /Summarizing/.test((await bar(p)).status), 5000);
    await p.close();
    await kit.sleep(1000);
    const counting = await badge();
    check('B2 with the popup closed, the icon counts the videos left', /^[1-3]$/.test(counting), counting);
    p = await popup();
    list = (await rows(p)).filter(r => r.queued);
    b = await bar(p);
    check('B3 reopened mid-batch, each row says where it is', list.some(r => r.pts === 'Summarizing…') && list.some(r => /^Waiting · 10:00$|^Couldn't summarize/.test(r.pts))
      && /^Summarizing [1-3] of 3 · you can close this menu$/.test(b.status), { list, status: b.status });
    await p.screenshot({ path: path.join(SHOTS, 'journey-11-batch-running.png') });
    await p.close();
    await kit.waitFor(async () => {
      const lib = (await kit.storage(browser, 'library:u:batcher'))['library:u:batcher'] || {};
      return Boolean(lib[B1] && lib[B3]) && await badge() === '';
    }, 40000);
    p = await popup();
    list = await rows(p);
    b = await bar(p);
    const two = list.find(r => r.title === 'Batch two');
    check('B4 the finished batch summarized the others with nobody watching', list.filter(r => !r.queued && /^Batch (one|three)$/.test(r.title)).length === 2, list);
    check('B5 the one it could not do says why, and stays ticked', two && two.queued && two.pts === "Couldn't summarize · private or members-only" && two.ticked
      && b.status === "2 of 3 done · 1 couldn't be summarized", { two, status: b.status });
    await p.screenshot({ path: path.join(SHOTS, 'journey-12-batch-finished.png') });
    await p.close();
    await kit.control(PORT, '/test/delay?ms=0');

    // ── A checkout still open names its plan ──
    await kit.control(PORT, '/test/credits?uid=buyer&free=0');
    await useAccount('buyer');
    await kit.control(PORT, '/test/checkout-open?plan=starter');
    const buy = video('jrnBuyer001', 'Before paying', 600);
    await openVideo(buy);
    await page.evaluate(() => document.querySelector('#yt-sum-usage .yt-sum-more')?.click());
    await waitPanel(x => x.state === 'upgrade', 5000);
    await page.evaluate(() => [...document.querySelectorAll('#yt-sum-plans .yt-sum-plan')].find(x => x.querySelector('.yt-sum-plan-name')?.textContent === 'Standard')?.click());
    await kit.waitFor(() => page.evaluate(() => !document.getElementById('yt-sum-plans-error').hidden), 5000);
    const said = await page.evaluate(() => { const e = document.getElementById('yt-sum-plans-error'); return { text: e.textContent, neutral: e.classList.contains('is-neutral') }; });
    const open = new RegExp(`^Your Starter checkout is still open\\. Click Starter to reopen it, or choose another plan after ${TIME}\\.$`);
    check('K1 the panel names the checkout still open and when another plan can start', open.test(said.text) && said.neutral, said);
    await page.screenshot({ path: path.join(SHOTS, 'journey-13-checkout-open.png') });
    p = await popup('plans');
    await p.evaluate(() => [...document.querySelectorAll('#plan-list .plan')].find(x => x.querySelector('.plan-name')?.textContent === 'Standard')?.click());
    await kit.waitFor(() => p.evaluate(() => Boolean(document.getElementById('plan-error').textContent)), 5000);
    const popupSaid = await p.evaluate(() => document.getElementById('plan-error').textContent);
    check('K2 the popup says the same', open.test(popupSaid), popupSaid);
    await p.close();
    await kit.control(PORT, '/test/checkout-open');
  } catch (err) {
    check('RUN', false, String(err && err.stack).slice(0, 600));
  } finally {
    await kit.close(browser);
    if (server) server.kill();
    fs.rmSync(DL, { recursive: true, force: true });
    const passed = results.filter(r => r.pass).length;
    console.log(`${passed}/${results.length} passed`);
    fs.writeFileSync(path.join(kit.OUT, 'journeys-results.json'), JSON.stringify(results, null, 1));
    process.exit(passed === results.length ? 0 : 1);
  }
})();
