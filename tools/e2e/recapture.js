// Re-captures the states changed by the last fixes, using the same profile (0 free credits left,
// two videos in the library) so nothing here costs a Gemini call.
const puppeteer = require('puppeteer-core');
const fs = require('fs'); const path = require('path'); const { execSync } = require('child_process');
const EXT = path.resolve(__dirname, '..', '..');
const HERE = __dirname, OUT = path.join(HERE, 'out'), PROFILE = path.join(HERE, 'profile');
const chrome = execSync(`find "${path.join(HERE, 'browsers')}" -type f -name "Google Chrome for Testing"`).toString().trim().split('\n')[0];
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const notes = [];
async function shot(page, file, note) { await page.screenshot({ path: path.join(OUT, file) }); notes.push({ file, note }); log('shot', file, '—', note); }
const visible = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; const cs = getComputedStyle(el); return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden'; }, sel);
const text = (page, sel) => page.evaluate((s) => document.querySelector(s)?.textContent?.replace(/\s+/g, ' ').trim() || '', sel);
const domClick = (page, sel) => page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; el.click(); return true; }, sel);
async function waitVisible(page, sel, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await visible(page, sel)) return true; await sleep(500); } return false; }

(async () => {
  const browser = await puppeteer.launch({
    executablePath: chrome, headless: false, userDataDir: PROFILE, defaultViewport: { width: 1280, height: 800 }, protocolTimeout: 240000,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--window-size=1300,920', '--window-position=40,40', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--lang=en-US'],
    ignoreDefaultArgs: ['--enable-automation', '--disable-extensions'],
  });
  const page = await browser.newPage();
  page.on('dialog', d => d.dismiss().catch(() => {}));

  // 1. Reopen a summarized video: the panel should restore from the library, free.
  await page.goto('https://www.youtube.com/watch?v=MUWUHf-rzks', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('#yt-summarizer-sidebar', { timeout: 25000 });
  const restored = await waitVisible(page, '#yt-sum-result', 15000);
  log('restored from library without clicking:', restored, '· cost line:', JSON.stringify(await text(page, '#yt-sum-usage')));
  await sleep(1500);
  await shot(page, '25-restored-from-library.png', `Reopening a video already summarized: result shown without a click, no credit spent (restored: ${restored})`);
  // Real jump-to test on a chapter that is not 0:00
  await domClick(page, '.yt-sum-tab[data-tab="chapters"]'); await sleep(500);
  const labels = await page.$$eval('#yt-sum-chapters-list .yt-sum-ts', els => els.map(e => e.textContent.trim()));
  const idx = Math.min(2, labels.length - 1);
  await page.evaluate((i) => document.querySelectorAll('#yt-sum-chapters-list .yt-sum-ts')[i].click(), idx); await sleep(1800);
  const at = await page.evaluate(() => document.querySelector('#movie_player video')?.currentTime);
  const [mm, ss] = (labels[idx] || '0:00').split(':').map(Number);
  log(`jump-to chapter ${idx + 1} "${labels[idx]}" (=${mm * 60 + ss}s) → player at ${at && at.toFixed(1)}s`);
  notes.push({ check: 'jump-to', target: labels[idx], targetSec: mm * 60 + ss, playerAt: at });
  await shot(page, '26-jump-to-chapter.png', `Clicked chapter ${idx + 1} ("${labels[idx]}"): player moved to ${at && Math.round(at)}s`);
  await domClick(page, '.yt-sum-tab[data-tab="clips"]'); await sleep(600);
  await shot(page, '27-clips-restored.png', 'Clips tab on the restored result');

  // 2. Paywall with the badge and error-copy fixes
  await page.goto('https://www.youtube.com/watch?v=9bZkp7q19f0', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('#yt-summarizer-sidebar', { timeout: 25000 }); await sleep(2500);
  await domClick(page, '#yt-sum-btn');
  const pw = await waitVisible(page, '#yt-sum-upgrade', 15000);
  await sleep(600);
  const badge = await page.evaluate(() => { const el = document.querySelector('#yt-sum-plans .is-best .yt-sum-plan-name'); if (!el) return null; const cs = getComputedStyle(el, '::after'); return { content: cs.content, overflow: el.scrollWidth > el.clientWidth }; });
  log('paywall shown:', pw, '· badge:', JSON.stringify(badge));
  await shot(page, '28-paywall.png', `Paywall after fixes: "${await text(page, '#yt-sum-upgrade-title')}" — badge ::after is ${badge && badge.content}, clipped: ${badge && badge.overflow}`);
  await domClick(page, '#yt-sum-plans button'); await sleep(3000);
  await shot(page, '29-plan-click.png', `Clicking a plan today (no Google client yet): "${await text(page, '#yt-sum-plans-error')}"`);
  await domClick(page, '#yt-sum-plans-back'); await sleep(500);
  await shot(page, '30-not-now.png', `After "Not now": back to "${await text(page, '#yt-sum-usage')}"`);

  fs.writeFileSync(path.join(OUT, 'recapture.json'), JSON.stringify(notes, null, 2));
  await browser.close(); log('done');
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
