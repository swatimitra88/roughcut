// Drives the real extension in a real Chrome and captures every user-facing state.
const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

const EXT = path.resolve(__dirname, '..', '..');
const HERE = __dirname;
const OUT = path.join(HERE, 'out');
const PROFILE = path.join(HERE, 'profile');
// The unpacked copy's ID the server allows, from the git-ignored config.local.json.
const LOCAL_CONFIG = path.join(EXT, 'config.local.json');
const EXPECTED_ID = fs.existsSync(LOCAL_CONFIG) ? JSON.parse(fs.readFileSync(LOCAL_CONFIG, 'utf8')).devExtensionId || '' : '';

const VIDEOS = [
  { id: 'aircAruvnKk', why: 'long (19 min): still 1 credit, since a credit covers up to 31 minutes' },
  { id: 'MUWUHf-rzks', why: 'mid-length: a normal 1-credit video' },
  { id: '9bZkp7q19f0', why: 'short, hugely replayed: heatmap-backed clips, or the paywall' },
  { id: 'rhgwIhB58PA', why: 'fallback to reach the paywall if credits remain' },
];

function findChrome() {
  const r = path.join(HERE, 'browsers');
  if (fs.existsSync(r)) {
    const hits = execSync(`find "${r}" -type f -name "Google Chrome for Testing" 2>/dev/null || true`).toString().trim().split('\n').filter(Boolean);
    if (hits.length) return hits[0];
  }
  return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
}

const manifest = [];
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function shot(page, name, note) {
  const n = manifest.filter(m => m.file).length + 1;
  const file = `${String(n).padStart(2, '0')}-${name}.png`;
  await page.screenshot({ path: path.join(OUT, file) });
  manifest.push({ file, name, note, url: page.url() });
  log('shot', file, '—', note);
}
async function visible(page, sel) {
  return page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; const cs = getComputedStyle(el); return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden'; }, sel);
}
async function text(page, sel) { return page.evaluate((s) => document.querySelector(s)?.textContent?.replace(/\s+/g, ' ').trim() || '', sel); }
async function count(page, sel) { return page.evaluate((s) => document.querySelectorAll(s).length, sel); }
async function waitOutcome(page, ms = 150000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    for (const s of ['#yt-sum-result', '#yt-sum-upgrade', '#yt-sum-error']) if (await visible(page, s)) return s;
    await sleep(1000);
  }
  return null;
}
async function dismissConsent(page) {
  try {
    const btn = await page.$('button[aria-label^="Accept"], button[aria-label*="Accept all"]');
    if (btn) { await btn.click(); await sleep(1500); log('consent dismissed'); }
  } catch {}
}

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
  const chrome = findChrome();
  log('chrome:', chrome);
  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: false,
    userDataDir: PROFILE,
    defaultViewport: { width: 1280, height: 800 },
    args: [
      `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
      '--window-size=1300,920', '--window-position=40,40',
      '--no-first-run', '--no-default-browser-check', '--mute-audio', '--lang=en-US',
    ],
    ignoreDefaultArgs: ['--enable-automation', '--disable-extensions'],
    protocolTimeout: 300000,
  });
  let extId = null;
  try {
    const sw = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 20000 });
    extId = new URL(sw.url()).host;
  } catch { log('!! extension service worker never appeared — extension not loaded'); }
  log('extension id:', extId, !EXPECTED_ID ? '(no devExtensionId in config.local.json, allowlist not checked)' : extId === EXPECTED_ID ? '(allowlisted)' : '!! NOT the allowlisted id');

  const errors = [];
  const page = await browser.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(`[console] ${m.text().slice(0, 220)}`); });
  page.on('pageerror', e => errors.push(`[pageerror] ${String(e).slice(0, 220)}`));
  page.on('dialog', async d => { log('!! dialog:', d.type(), JSON.stringify(d.message()).slice(0, 200)); await d.dismiss().catch(() => {}); });

  // Diagnostics: is the renderer answering? If not, interrupt it and print where it is.
  const cdp = await page.createCDPSession();
  await cdp.send('Debugger.enable');
  cdp.on('Debugger.paused', e => {
    log('!! renderer interrupted; top frames:');
    for (const f of e.callFrames.slice(0, 10)) log(`     ${f.functionName || '(anon)'}  ${f.url.replace(/^.*\//, '')}:${f.location.lineNumber + 1}`);
    cdp.send('Debugger.resume').catch(() => {});
  });
  async function responsive(ms = 4000) {
    return Promise.race([page.evaluate(() => 1).then(() => true).catch(() => false), sleep(ms).then(() => false)]);
  }
  async function domClick(sel) {
    // One CDP round-trip; puppeteer's click() needs several, and each can hang on a busy page.
    return page.evaluate((s) => { const el = document.querySelector(s); if (!el) return false; el.click(); return true; }, sel);
  }

  let first = true;
  for (const v of VIDEOS) {
   try {
    log('—— video', v.id, '·', v.why);
    await page.goto(`https://www.youtube.com/watch?v=${v.id}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await dismissConsent(page);
    try { await page.waitForSelector('#yt-summarizer-sidebar', { timeout: 25000 }); }
    catch { await shot(page, `no-panel-${v.id}`, 'Panel did not appear within 25s'); continue; }
    await sleep(3500);
    const usage = await text(page, '#yt-sum-usage');
    const dur = await page.evaluate(() => document.querySelector('#movie_player video')?.duration || null);
    log('cost line:', JSON.stringify(usage), '· duration', dur && Math.round(dur) + 's');
    await shot(page, first ? 'panel-idle' : `panel-idle-${v.id}`, `Before clicking anything. Cost line: "${usage}" · video ${Math.round(dur || 0)}s`);
    log('renderer responsive before click:', await responsive());
    const clicked = await Promise.race([domClick('#yt-sum-btn'), sleep(8000).then(() => 'hung')]);
    log('click dispatched:', clicked);
    let frozenFor = 0;
    for (let i = 0; i < 6; i++) { await sleep(1000); if (await responsive(2500)) { frozenFor = 0; break; } frozenFor += 1; }
    if (frozenFor) { log('!! renderer unresponsive after click — pausing to read the stack'); await cdp.send('Debugger.pause').catch(e => log('pause failed', e.message)); await sleep(3000); }
    if (await visible(page, '#yt-sum-loading')) await shot(page, `loading-${v.id}`, `Loading: "${await text(page, '#yt-sum-loading-label')}" · note: "${await text(page, '#yt-sum-loading-note')}"`);
    const t0 = Date.now();
    const outcome = await waitOutcome(page);
    log('outcome:', outcome, 'after', Math.round((Date.now() - t0) / 1000) + 's');
    if (outcome === '#yt-sum-result') {
      await sleep(800);
      await shot(page, `summary-${v.id}`, `Summary tab, ${Math.round((Date.now() - t0) / 1000)}s after clicking. Cost line now: "${await text(page, '#yt-sum-usage')}"`);
      await domClick('.yt-sum-tab[data-tab="chapters"]'); await sleep(600);
      await shot(page, `chapters-${v.id}`, `Chapters tab — ${await count(page, '#yt-sum-chapters-list .yt-sum-ts')} chapters, each a jump-to button`);
      await domClick('.yt-sum-tab[data-tab="clips"]'); await sleep(600);
      const hotspotNote = await text(page, '#yt-sum-clips-hotspot-note');
      const badges = await page.evaluate(() => [...document.querySelectorAll('#yt-sum-clips-list *')].filter(e => e.children.length === 0 && /most replayed/i.test(e.textContent || '')).length);
      await shot(page, `clips-${v.id}`, `Clips tab — ${await count(page, '#yt-sum-clips-list .yt-sum-ts')} clips · hotspot note: "${hotspotNote}" · "Most replayed" badges: ${badges}`);
      try {
        await domClick('.yt-sum-tab[data-tab="chapters"]'); await sleep(300);
        const target = await text(page, '#yt-sum-chapters-list .yt-sum-ts');
        await domClick('#yt-sum-chapters-list .yt-sum-ts'); await sleep(1500);
        const at = await page.evaluate(() => document.querySelector('#movie_player video')?.currentTime);
        log('jump-to', JSON.stringify(target), '→ player at', at && Math.round(at) + 's');
        manifest.push({ check: 'jump-to', video: v.id, target, playerAt: at });
      } catch (e) { log('jump-to check skipped:', e.message); }
      await domClick('.yt-sum-tab[data-tab="summary"]'); await sleep(300);
      await domClick('#yt-sum-save'); await sleep(700);
      await shot(page, `saved-${v.id}`, `After "Save for later": the button now reads "${await text(page, '#yt-sum-save-label')}"`);
    } else if (outcome === '#yt-sum-upgrade') {
      await sleep(600);
      await shot(page, `paywall-${v.id}`, `Paywall: "${await text(page, '#yt-sum-upgrade-title')}" — "${await text(page, '#yt-sum-upgrade-msg')}" · plan buttons: ${await count(page, '#yt-sum-plans button')} · pack link visible: ${await visible(page, '#yt-sum-pack')}`);
      const plan = await page.$('#yt-sum-plans button');
      if (plan) {
        await plan.click(); await sleep(3000);
        await shot(page, `plan-click-${v.id}`, `After clicking a plan with no Google client configured. Error line: "${await text(page, '#yt-sum-plans-error')}" · sign-in note visible: ${await visible(page, '#yt-sum-signin-note')}`);
      }
      const back = await page.$('#yt-sum-plans-back'); if (back) { await back.click(); await sleep(500); }
    } else if (outcome === '#yt-sum-error') {
      await shot(page, `error-${v.id}`, `Error state: "${await text(page, '#yt-sum-error-msg')}"`);
    } else {
      await shot(page, `timeout-${v.id}`, `No outcome within 150s. Label: "${await text(page, '#yt-sum-loading-label')}"`);
    }
    first = false;
   } catch (e) { log('!! video step failed:', v.id, e.message.split('\n')[0]); try { await shot(page, `failed-${v.id}`, `Run error: ${e.message.split('\n')[0]}`); } catch {} }
  }

  if (extId) {
    const pop = await browser.newPage();
    await pop.setViewport({ width: 400, height: 600 });
    pop.on('console', m => { if (m.type() === 'error') errors.push(`[popup console] ${m.text().slice(0, 220)}`); });
    pop.on('pageerror', e => errors.push(`[popup pageerror] ${String(e).slice(0, 220)}`));
    await pop.goto(`chrome-extension://${extId}/popup.html`, { waitUntil: 'load' });
    await sleep(1500);
    await shot(pop, 'popup-library', `Popup, library view: "${await text(pop, '#library-count')}" · footer: "${await text(pop, '#footer-credits')}"`);
    const row = await pop.$('#library-list .row');
    if (row) {
      await row.click(); await sleep(900);
      await shot(pop, 'popup-detail', `Detail view: "${await text(pop, '#detail-title')}" · chapters ${await count(pop, '#detail-chapters button')} · clips ${await count(pop, '#detail-clips button')}`);
      const back = await pop.$('#nav-back'); if (back) { await back.click(); await sleep(400); }
    }
    const settings = await pop.$('#nav-settings');
    if (settings) { await settings.click(); await sleep(700); await shot(pop, 'popup-settings', `Settings: "${await text(pop, '#settings-credits-text')}" · storage: "${await text(pop, '#storage-label')}"`); }
    const plans = await pop.$('#settings-plans');
    if (plans) { await plans.click(); await sleep(900); await shot(pop, 'popup-plans', `Plans view: ${await count(pop, '#plan-list .plan')} plan cards · pack link: "${await text(pop, '#plan-list .plan-link')}" · fine print: "${await text(pop, '#view-plans .plan-note')}"`); }
  }

  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({ extId, errors, shots: manifest }, null, 2));
  log('console/page errors captured:', errors.length); errors.slice(0, 12).forEach(e => log('   ', e));
  await browser.close();
  log('done:', manifest.filter(m => m.file).length, 'screenshots in', OUT);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
