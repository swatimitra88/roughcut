// Each Google account sees only its own library; signed out sees nothing; the
// existing library survives the update. Run: node tools/local-test/owner-flow.js
const fs = require('fs');
const path = require('path');
const kit = require('./kit');

const PORT = 8850;
const SHOTS = path.join(kit.OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const results = [];
const check = (id, pass, detail) => { results.push({ id, pass }); console.log(pass ? 'PASS' : 'FAIL', id, detail === undefined ? '' : JSON.stringify(detail)); };
const b64u = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const mint = (uid) => `${b64u(JSON.stringify({ uid, email: `${uid}@example.com`, exp: Math.floor(Date.now() / 1000) + 3600 }))}.local-test`;
const A = 'acctA', B = 'acctB';
const X = 'aircAruvnKk', Y = 'Hzgzim5m7oU', Z = 'arj7oStGLkU', W = 'R9OHn5ZF4Uo', V = '0fKBhvDjuy0', U = 'H14bBuluwB8';

let server, browser, page;
const keys = async () => Object.keys(await kit.storage(browser));
async function popupList() {
  const p = await kit.openPopup(browser);
  await kit.sleep(800);
  const r = await p.evaluate(() => ({
    rows: document.querySelectorAll('#library-list .row').length,
    empty: document.getElementById('library-empty').hidden ? null : document.getElementById('empty-title').textContent,
  }));
  return { p, ...r };
}
async function signIn(uid, opts) {
  await kit.control(PORT, `/test/next-uid?uid=${uid}`);
  await kit.stubGoogle(browser, opts);
  await kit.message(browser, { type: 'SIGN_IN' });
  await kit.waitFor(async () => Boolean((await kit.storage(browser, 'session')).session), 15000);
}
const signOut = () => kit.message(browser, { type: 'SIGN_OUT' });
const waitState = (s, ms = 30000) => kit.waitFor(async () => (await kit.panel(page)).state === s, ms);

(async () => {
  server = kit.startServer(PORT);
  await kit.sleep(800);
  try {
    browser = await kit.launch({ port: PORT });
    page = (await browser.pages())[0] || await browser.newPage();

    // ── An existing user updates: one shared library under the old keys ──
    const entry = (id) => ({ videoId: id, title: `Video ${id}`, channel: 'Ch', thumbnail: '', url: `https://www.youtube.com/watch?v=${id}`,
      summary: { takeaways: [`Saved point of ${id}`], fullSummary: `Saved summary of ${id}.` }, chapters: [], clips: [], savedAt: Date.now() });
    await kit.setStorage(browser, {
      library: { [X]: entry(X) },
      queue: { [Y]: { videoId: Y, title: `Video ${Y}`, channel: 'Ch', thumbnail: '', url: '', collectionId: null, addedAt: Date.now() } },
      session: mint(A),
      account: { free: 5, freeLimit: 5, signedIn: true, email: `${A}@example.com`, linked: false, paid: null },
    });
    let L = await popupList();
    let k = await keys();
    check('U1 the library from before the update is still there', L.rows === 2, { rows: L.rows });
    check('U2 it now belongs to the signed-in account', k.includes(`library:u:${A}`) && !k.includes('library') && !k.includes('queue'), k.filter(x => /library|queue/.test(x)));
    await L.p.screenshot({ path: path.join(SHOTS, '1-A-library.png') }); await L.p.close();

    await kit.openVideo(page, X);
    await waitState('result', 20000);
    check('U3 the panel shows A\'s saved summary', (await kit.panel(page)).state === 'result', await kit.panel(page));

    // ── A signs out ──
    await signOut();
    await kit.waitFor(async () => (await kit.panel(page)).state === 'idle', 15000);
    check('S1 after sign-out the panel drops A\'s summary', (await kit.panel(page)).state === 'idle', await kit.panel(page));
    await page.screenshot({ path: path.join(SHOTS, '2-panel-after-sign-out.png') });
    L = await popupList();
    // The sign-in prompt at the top says why; the empty list no longer repeats it.
    check('S2 after sign-out the library is empty', L.rows === 0 && L.empty === 'No summaries yet', { rows: L.rows, empty: L.empty });
    await L.p.screenshot({ path: path.join(SHOTS, '3-library-signed-out.png') }); await L.p.close();
    check('S3 nothing was deleted', (await keys()).includes(`library:u:${A}`));

    // ── B signs in on the same browser ──
    await signIn(B);
    await kit.openVideo(page, X);
    check('B1 B\'s panel does not show A\'s summary', (await kit.panel(page)).state !== 'result', await kit.panel(page));
    L = await popupList();
    check('B2 B\'s library does not list A\'s videos', L.rows === 0 && L.empty === 'No summaries yet', { rows: L.rows, empty: L.empty });
    await L.p.screenshot({ path: path.join(SHOTS, '4-B-library.png') }); await L.p.close();
    await kit.openVideo(page, Z);
    await page.click('#yt-sum-save').catch(() => {}); await kit.sleep(1200);
    check('B3 B\'s save for later goes to B', (await keys()).includes(`queue:u:${B}`));

    // ── A signs back in ──
    await signOut();
    await signIn(A);
    L = await popupList();
    check('R1 A\'s two videos are back, and not B\'s', L.rows === 2, { rows: L.rows });
    await L.p.screenshot({ path: path.join(SHOTS, '5-A-back.png') }); await L.p.close();
    await kit.openVideo(page, X);
    await waitState('result', 20000);
    check('R2 A\'s summary is back on the panel', (await kit.panel(page)).state === 'result', await kit.panel(page));

    // ── The account changes while a summary is being made ──
    await kit.control(PORT, '/test/delay?ms=9000');
    await kit.openVideo(page, W);
    await page.click('#yt-sum-btn');
    await waitState('loading', 5000);
    await kit.sleep(1500);
    await signOut();
    await signIn(B);
    await kit.waitFor(async () => (await kit.panel(page)).state !== 'loading', 40000);
    await kit.sleep(1500);
    let all = await kit.storage(browser);
    check('X1 the summary went to A, who asked for it', Boolean((all[`library:u:${A}`] || {})[W]) && !(all[`library:u:${B}`] || {})[W]);
    check('X2 B\'s panel does not show it', (await kit.panel(page)).state !== 'result', await kit.panel(page));
    await kit.control(PORT, '/test/delay?ms=0');

    // ── An expired sign-in that needs a click asks for it (review fix) ──
    await kit.openVideo(page, U);
    await kit.control(PORT, `/test/expire?uid=${B}`);
    await kit.control(PORT, `/test/next-uid?uid=${B}`);
    await kit.stubGoogle(browser, { silent: 'fail', delay: 6000 });
    await page.click('#yt-sum-btn');
    const asked = await kit.waitFor(async () => (await kit.panel(page)).state === 'signin', 15000);
    check('E1 an expired sign-in shows the sign-in prompt', asked, await kit.panel(page));
    await page.screenshot({ path: path.join(SHOTS, '6-expired-sign-in.png') });
    const resumed = await kit.waitFor(async () => (await kit.panel(page)).state === 'result', 30000);
    check('E2 once signed in again, the summary carries on by itself', resumed, await kit.panel(page));

    // ── A popup batch whose sign-in is renewed partway through (review fix) ──
    await signOut();
    await signIn(A);
    await kit.openVideo(page, V); await page.click('#yt-sum-save').catch(() => {}); await kit.sleep(1000);
    await kit.openVideo(page, Z); await page.click('#yt-sum-save').catch(() => {}); await kit.sleep(1000);
    const bp = await kit.openPopup(browser);
    await kit.sleep(800);
    const picked = await bp.evaluate(() => { const b = [...document.querySelectorAll('.row.is-queued .row-check')]; b.forEach(x => x.click()); return b.length; });
    await kit.control(PORT, `/test/expire?uid=${A}`);
    await kit.stubGoogle(browser, { silent: 'ok' });
    await bp.evaluate(() => document.getElementById('act-summarize').click());
    // A batch that finishes clears its own line, so the wait is for the
    // library to hold both videos. Its status line is only read for the log:
    // it is still blank for a moment after the press.
    await kit.waitFor(async () => {
      const l = (await kit.storage(browser))[`library:u:${A}`] || {};
      return Boolean(l[V] && l[Z]);
    }, 60000);
    const note = await bp.evaluate(() => document.getElementById('select-status')?.textContent);
    all = await kit.storage(browser);
    const lib = all[`library:u:${A}`] || {};
    check('Q1 every picked video was summarized despite the renewal', picked >= 2 && lib[V] && lib[Z], { picked, note, V: Boolean(lib[V]), Z: Boolean(lib[Z]) });
    await bp.close();

    // ── Saved while signed out, then someone signs in ──
    await signOut();
    await kit.openVideo(page, U);
    await page.click('#yt-sum-save').catch(() => {}); await kit.sleep(1200);
    const guestHad = (await keys()).includes('queue:guest');
    await signIn(A);
    (await popupList()).p.close();
    all = await kit.storage(browser);
    check('G1 a save made while signed out goes to the next account that signs in', guestHad && Boolean((all[`queue:u:${A}`] || {})[U]) && !all['queue:guest'], { guestHad });

    // ── A popup left open as a tab, on one of A's summaries (review fix) ──
    const tab = await kit.openPopup(browser);
    await kit.sleep(800);
    await tab.evaluate(() => document.querySelector('#library-list .row:not(.is-queued)')?.click());
    await kit.sleep(800);
    const before = await tab.evaluate(() => document.getElementById('app').dataset.view);
    await signOut();
    await kit.sleep(2000);
    const after = await tab.evaluate(() => document.getElementById('app').dataset.view);
    check('T1 an open summary closes when its account signs out', before === 'detail' && after === 'library', { before, after });
    await tab.screenshot({ path: path.join(SHOTS, '7-open-tab-after-sign-out.png') });
    await tab.close();
  } catch (err) {
    check('RUN', false, String(err && err.stack).slice(0, 600));
  } finally {
    await kit.close(browser);
    if (server) server.kill();
    const passed = results.filter(r => r.pass).length;
    console.log(`${passed}/${results.length} passed`);
    fs.writeFileSync(path.join(kit.OUT, 'owner-flow-results.json'), JSON.stringify(results, null, 1));
    process.exit(passed === results.length ? 0 : 1);
  }
})();
