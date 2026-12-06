// The popup's library reads as a plain list until there is enough to sort.
// Run: node tools/local-test/popup-simple.js
const fs = require('fs');
const path = require('path');
const kit = require('./kit');

const PORT = 8851;
const SHOTS = path.join(kit.OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const results = [];
const check = (id, pass, detail) => { results.push({ id, pass }); console.log(pass ? 'PASS' : 'FAIL', id, detail === undefined ? '' : JSON.stringify(detail)); };
const b64u = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const mint = (uid) => `${b64u(JSON.stringify({ uid, email: `${uid}@example.com`, exp: Math.floor(Date.now() / 1000) + 3600 }))}.local-test`;
const IDS = ['aircAruvnKk', 'Hzgzim5m7oU', 'arj7oStGLkU', 'R9OHn5ZF4Uo', '0fKBhvDjuy0', 'H14bBuluwB8', 'pAdR36zD1yY', '8S0FDjFBj8o', 'zIwLWfaAg-8', 'PEROLnZA6p8', '-OJHeHP0XGM', 'f2O6mQkFiiw'];
const entry = (id, i) => ({ videoId: id, title: `Saved video ${i + 1}`, channel: 'Channel', thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, url: `https://www.youtube.com/watch?v=${id}`,
  summary: { takeaways: ['A point'], fullSummary: 'A summary.' }, chapters: [{ startSec: 0, title: 'Start', detail: '' }], clips: [], savedAt: Date.now() - i * 60000 });

let server, browser;
async function look(name, { count, collections = {} }) {
  const lib = Object.fromEntries(IDS.slice(0, count).map((id, i) => [id, entry(id, i)]));
  await kit.setStorage(browser, { 'library:u:viewer': lib, 'collections:u:viewer': collections, 'queue:u:viewer': {} });
  const p = await kit.openPopup(browser);
  await kit.sleep(1200);
  const seen = await p.evaluate(() => {
    const vis = (id) => { const e = document.getElementById(id); return Boolean(e && !e.hidden && e.getClientRects().length > 0); };
    return { rows: document.querySelectorAll('#library-list .row').length, search: vis('search-row'), filters: vis('state-bar'), collections: vis('collection-bar'), folderBox: vis('vault-nudge') };
  });
  await p.screenshot({ path: path.join(SHOTS, `popup-${name}.png`) });
  await p.close();
  return seen;
}

(async () => {
  server = kit.startServer(PORT);
  await kit.sleep(800);
  try {
    browser = await kit.launch({ port: PORT });
    await kit.setStorage(browser, { session: mint('viewer'), account: { free: 5, freeLimit: 5, signedIn: true, email: 'viewer@example.com', linked: false, paid: null }, vault_nudge_dismissed: false });

    let s = await look('2-videos', { count: 2 });
    check('P1 two videos: just the list and a search box', s.rows === 2 && s.search && !s.filters && !s.collections, s);
    check('P2 no folder box in the list', !s.folderBox, s);

    s = await look('12-videos', { count: 12 });
    check('P3 twelve videos: filters and collections appear', s.rows === 12 && s.search && s.filters && s.collections, s);

    s = await look('3-videos-with-collection', { count: 3, collections: { c1: { id: 'c1', name: 'Study', createdAt: Date.now() } } });
    check('P4 someone who made a collection still sees it', s.rows === 3 && s.collections && s.filters, s);

    const p = await kit.openPopup(browser);
    await p.evaluate(() => document.getElementById('nav-settings').click());
    await kit.sleep(800);
    const folder = await p.evaluate(() => { const g = document.getElementById('vault-group'); return Boolean(g && !g.hidden && g.getClientRects().length > 0) && document.getElementById('vault-choose')?.textContent; });
    check('P5 the folder option is in settings', folder === 'Choose folder', folder);
    const who = await p.evaluate(() => { const r = document.getElementById('settings-account-row'); return r && !r.hidden ? document.getElementById('settings-who').textContent : null; });
    check('P6 settings says which account is signed in', who === 'Signed in as viewer@example.com', who);
    await p.screenshot({ path: path.join(SHOTS, 'popup-settings.png') });
    await p.close();
  } catch (err) {
    check('RUN', false, String(err && err.stack).slice(0, 500));
  } finally {
    await kit.close(browser);
    if (server) server.kill();
    const passed = results.filter(r => r.pass).length;
    console.log(`${passed}/${results.length} passed`);
    process.exit(passed === results.length ? 0 : 1);
  }
})();
