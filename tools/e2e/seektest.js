// Jump-to test on a video whose player actually plays in this profile, plus a clean clips frame.
const puppeteer = require('puppeteer-core');
const path = require('path'); const { execSync } = require('child_process');
const EXT = path.resolve(__dirname, '..', '..');
const HERE = __dirname, OUT = path.join(HERE, 'out'), PROFILE = path.join(HERE, 'profile');
const chrome = execSync(`find "${path.join(HERE, 'browsers')}" -type f -name "Google Chrome for Testing"`).toString().trim().split('\n')[0];
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const domClick = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; el.click(); return true; }, sel);
const visible = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; const cs = getComputedStyle(el); return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden'; }, sel);
async function waitVisible(page, sel, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await visible(page, sel)) return true; await sleep(500); } return false; }
const playerState = (page) => page.evaluate(() => { const p = document.querySelector('#movie_player'); const v = document.querySelector('#movie_player video'); return { ad: !!p?.classList.contains('ad-showing'), error: !!document.querySelector('.ytp-error'), t: v?.currentTime ?? null, dur: v?.duration ?? null, paused: v?.paused ?? null, ready: v?.readyState ?? null }; });

(async () => {
  const browser = await puppeteer.launch({
    executablePath: chrome, headless: false, userDataDir: PROFILE, defaultViewport: { width: 1280, height: 800 }, protocolTimeout: 240000,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--window-size=1300,920', '--window-position=40,40', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--lang=en-US', '--autoplay-policy=no-user-gesture-required'],
    ignoreDefaultArgs: ['--enable-automation', '--disable-extensions'],
  });
  const page = await browser.newPage();
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.goto('https://www.youtube.com/watch?v=aircAruvnKk', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('#yt-summarizer-sidebar', { timeout: 25000 });
  log('restored:', await waitVisible(page, '#yt-sum-result', 15000));
  // Let any pre-roll run its course; skip it when the button appears.
  for (let i = 0; i < 20; i++) {
    const st = await playerState(page);
    if (!st.ad && st.ready >= 2 && st.dur > 60) { log('content playing:', JSON.stringify(st)); break; }
    await domClick(page, '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern'); await sleep(1500);
    if (i === 19) log('!! never reached content:', JSON.stringify(st));
  }
  await domClick(page, '.yt-sum-tab[data-tab="clips"]'); await sleep(600);
  await page.screenshot({ path: path.join(OUT, '31-clips-clean.png') }); log('shot 31-clips-clean.png');
  await domClick(page, '.yt-sum-tab[data-tab="chapters"]'); await sleep(400);
  const labels = await page.$$eval('#yt-sum-chapters-list .yt-sum-ts', els => els.map(e => e.textContent.trim()));
  for (const idx of [2, 5]) {
    if (idx >= labels.length) continue;
    const before = await playerState(page);
    await page.evaluate((i) => document.querySelectorAll('#yt-sum-chapters-list .yt-sum-ts')[i].click(), idx); await sleep(2000);
    const after = await playerState(page);
    const [mm, ss] = labels[idx].split(':').map(Number);
    log(`jump-to chapter ${idx + 1} "${labels[idx]}" (${mm * 60 + ss}s): before ${before.t?.toFixed(1)}s → after ${after.t?.toFixed(1)}s · ad=${after.ad} error=${after.error} ready=${after.ready}`);
  }
  await page.screenshot({ path: path.join(OUT, '32-jump-to-verified.png') }); log('shot 32-jump-to-verified.png');
  await browser.close(); log('done');
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
