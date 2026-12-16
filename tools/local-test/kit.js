// Helpers for browser tests against fake-server.js, using the Chrome already
// installed on this Mac. Branded Chrome stopped honouring --load-extension in
// version 137; puppeteer's installExtension (the DevTools protocol's
// Extensions.loadUnpacked) still works. Every run uses a fresh throwaway
// profile under out/, never the person's own, and runs headless.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const REPO = path.resolve(__dirname, '../..');
const OUT = path.join(__dirname, 'out');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// A copy of the built extension that talks to the fake server.
function buildExtension(port) {
  // The tests stub Google's sign-in window, so any well-formed client id will
  // do; a dummy one keeps them working in a checkout with no config.local.json.
  execFileSync('node', ['build.js'], { cwd: REPO, stdio: 'ignore', env: { ...process.env, GOOGLE_CLIENT_ID: 'local-test.apps.googleusercontent.com' } });
  const ext = path.join(OUT, `ext-${port}`);
  fs.rmSync(ext, { recursive: true, force: true });
  fs.mkdirSync(path.join(ext, 'dist'), { recursive: true });
  for (const f of ['manifest.json', 'popup.html', 'popup.css', 'sidebar.css']) fs.copyFileSync(path.join(REPO, f), path.join(ext, f));
  fs.cpSync(path.join(REPO, 'icons'), path.join(ext, 'icons'), { recursive: true });
  for (const f of fs.readdirSync(path.join(REPO, 'dist'))) {
    const src = fs.readFileSync(path.join(REPO, 'dist', f), 'utf8');
    fs.writeFileSync(path.join(ext, 'dist', f), src.split('https://roughcut-api.roughcut-aria.workers.dev').join(`http://localhost:${port}`));
  }
  const m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  delete m.key;
  m.host_permissions = [...(m.host_permissions || []), `http://localhost:${port}/*`];
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(m, null, 2));
  return ext;
}

function startServer(port) {
  const child = spawn('node', [path.join(__dirname, 'fake-server.js'), String(port)], { stdio: 'ignore' });
  return child;
}
const control = (port, q) => fetch(`http://localhost:${port}${q}`).then(r => r.json());

// The Mac ran out of memory once with several test browsers; wait for room.
function freeMB() {
  try {
    const vm = execFileSync('vm_stat').toString();
    const page = Number(/page size of (\d+)/.exec(vm)[1]);
    const n = (k) => Number((new RegExp(`${k}:\\s+(\\d+)`).exec(vm) || [0, 0])[1]);
    return Math.round((n('Pages free') + n('Pages inactive') + n('Pages speculative')) * page / 1048576);
  } catch { return 4096; }
}

// args: extra Chrome flags for one suite, e.g. keeping it off the network.
async function launch({ port, width = 1280, height = 800, args = [] }) {
  for (let i = 0; i < 24 && freeMB() < 1000; i++) await sleep(5000);
  const ext = buildExtension(port);
  const profile = fs.mkdtempSync(path.join(OUT, 'profile-'));
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true, pipe: true, enableExtensions: true, userDataDir: profile,
    defaultViewport: { width, height }, protocolTimeout: 300000,
    args: ['--no-first-run', '--no-default-browser-check', '--mute-audio', '--lang=en-US', '--autoplay-policy=no-user-gesture-required', ...args],
  });
  const id = await browser.installExtension(ext);
  browser.__id = id; browser.__port = port; browser.__profile = profile;
  await sleep(2500);
  for (const p of await browser.pages()) if (p.url().includes('#welcome')) await p.close().catch(() => {});
  return browser;
}

async function close(browser) {
  if (!browser) return;
  const profile = browser.__profile;
  await browser.close().catch(() => {});
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
}

async function worker(browser) {
  const t = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().startsWith(`chrome-extension://${browser.__id}/`), { timeout: 30000 });
  return t.worker();
}
const storage = async (browser, keys = null) => (await worker(browser)).evaluate((k) => chrome.storage.local.get(k), keys);
const setStorage = async (browser, obj) => (await worker(browser)).evaluate((o) => chrome.storage.local.set(o), obj);

// Google's window, answered at once with a code the fake server accepts. Put
// back before every sign-in: Chrome restarts an idle service worker.
// silent: 'ok' lets a background renewal (no window) succeed, 'fail' makes
// it need a click, as when Google's own sign-in has lapsed.
// delay is how long the person takes in Google's window.
async function stubGoogle(browser, { silent = 'ok', delay = 0 } = {}) {
  const w = await worker(browser);
  await w.evaluate((silent, delay) => {
    chrome.identity.launchWebAuthFlow = async ({ url, interactive }) => {
      if (!interactive && silent !== 'ok') throw new Error('User interaction required.');
      if (interactive && delay) await new Promise(r => setTimeout(r, delay));
      const u = new URL(url);
      return `${u.searchParams.get('redirect_uri')}?code=local-test&state=${u.searchParams.get('state')}`;
    };
  }, silent, delay);
}

async function openPopup(browser, hash = '') {
  const p = await browser.newPage();
  await p.setViewport({ width: 400, height: 600 });
  await p.goto(`chrome-extension://${browser.__id}/popup.html${hash ? '#' + hash : ''}`);
  await sleep(1800);
  return p;
}
// A message from an extension page, as the popup's own buttons send them.
async function message(browser, msg) {
  const p = await openPopup(browser);
  const r = await p.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  await sleep(1200);
  await p.close();
  return r;
}

async function skipAd(page, ms = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const ad = await page.evaluate(() => document.querySelector('#movie_player')?.classList.contains('ad-showing')).catch(() => false);
    if (!ad) return;
    await page.evaluate(() => document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern')?.click()).catch(() => {});
    await sleep(1000);
  }
}
async function openVideo(page, id) {
  await page.goto(`https://www.youtube.com/watch?v=${id}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(1500);
  const consent = await page.$('button[aria-label^="Accept"], button[aria-label*="Accept all"]');
  if (consent) { await consent.click().catch(() => {}); await sleep(1500); }
  await page.waitForSelector('#yt-summarizer-sidebar', { timeout: 40000 });
  await skipAd(page);
  await sleep(2000);
}
const panel = (page) => page.evaluate(() => {
  const vis = (id) => { const e = document.getElementById(id); return Boolean(e && !e.hidden && e.getClientRects().length > 0); };
  return {
    state: ['idle', 'loading', 'result', 'error', 'upgrade', 'signin'].find(s => vis('yt-sum-' + s)) || null,
    btn: document.getElementById('yt-sum-btn')?.textContent || null,
    saveLabel: document.getElementById('yt-sum-save-label')?.textContent || null,
  };
});
async function waitFor(fn, ms, step = 300) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(step); } return false; }

module.exports = { OUT, sleep, startServer, control, launch, close, worker, storage, setStorage, stubGoogle, openPopup, message, openVideo, skipAd, panel, waitFor };
