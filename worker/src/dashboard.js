// Served from the Worker rather than a static host because it has to reach D1,
// and because gating it on the same secret keeps spend data off the open web.
export const DASHBOARD_HTML = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Roughcut — consumption</title>
<style>
:root{--bg:#0A0E0C;--surf:#121815;--line:#26332D;--hair:#1B2521;
--tx:#E6EEE9;--mut:#9AAAA2;--dim:#6C7C74;--em:#10B981;--em2:#6EE7B7;--gold:#D9B75C;--red:#E8615C;
--mono:ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);
font:400 14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:920px;margin:0 auto;padding:36px 24px 80px}
h1{font-size:20px;font-weight:650;margin:0 0 4px;letter-spacing:-.01em}
.sub{color:var(--dim);font-family:var(--mono);font-size:11px;margin:0 0 28px}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:28px}
.card{background:var(--surf);border:1px solid var(--line);border-radius:10px;padding:14px 15px}
.k{font-family:var(--mono);font-size:9.5px;letter-spacing:.11em;text-transform:uppercase;color:var(--dim);margin-bottom:7px}
.v{font-size:23px;font-weight:650;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.v.em{color:var(--em2)} .v.gold{color:var(--gold)} .v.red{color:var(--red)}
.n{font-size:11px;color:var(--dim);margin-top:3px;font-family:var(--mono)}
h2{font-size:11px;font-family:var(--mono);letter-spacing:.11em;text-transform:uppercase;
color:var(--dim);margin:0 0 12px;display:flex;align-items:center;gap:10px}
h2::after{content:"";flex:1;height:1px;background:var(--hair)}
.tbl{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:right;font-family:var(--mono);font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;
color:var(--dim);padding:0 0 8px 12px;border-bottom:1px solid var(--line);white-space:nowrap}
th:first-child,td:first-child{text-align:left;padding-left:0}
td{padding:9px 0 9px 12px;border-bottom:1px solid var(--hair);text-align:right;
font-variant-numeric:tabular-nums;color:var(--mut);white-space:nowrap}
td:first-child{font-family:var(--mono);font-size:12px;color:var(--tx)}
tr:last-child td{border-bottom:none}
.bar{height:4px;border-radius:99px;background:#070A09;overflow:hidden;margin-top:8px}
.fill{height:100%;background:var(--em);border-radius:99px}
.fill.warn{background:var(--gold)} .fill.over{background:var(--red)}
.foot{margin-top:28px;padding-top:16px;border-top:1px solid var(--hair);
font-size:12px;color:var(--dim);line-height:1.7}
.err{color:var(--red);font-family:var(--mono);font-size:12px}
.pay{display:grid;gap:12px;margin-bottom:28px}
.line{background:var(--surf);border:1px solid var(--line);border-radius:10px;padding:12px 15px;font-size:13px;color:var(--mut)}
.line b{color:var(--tx);font-weight:600}
.line.bad{border-color:#5a2a28} .line.bad b.h{color:var(--red)}
.line.good b.h{color:var(--em2)}
.line ul{margin:6px 0 0;padding-left:18px} .line li{margin:3px 0}
.line .note{color:var(--dim);font-size:12px}
.paid th,.paid td{text-align:left;vertical-align:top} .paid td{white-space:normal;padding-right:12px} .paid td:first-child{white-space:nowrap}
button.act{font:inherit;font-size:12px;padding:4px 10px;border-radius:6px;border:1px solid var(--em);
background:transparent;color:var(--em2);cursor:pointer}
button.act:disabled{opacity:.5;cursor:progress}
input.em{font:inherit;font-size:12px;padding:3px 6px;border-radius:6px;border:1px solid var(--line);
background:#070A09;color:var(--tx);width:190px}
button.act:focus-visible,input.em:focus-visible{outline:2px solid var(--em2);outline-offset:1px}
@media(max-width:640px){.grid{grid-template-columns:1fr 1fr}}
</style></head><body><div class="wrap">
<h1>Consumption</h1>
<p class="sub" id="stamp">loading…</p>
<div class="grid" id="cards"></div>
<h2>Service</h2>
<div class="pay">
<div class="line" id="svc-gemini">Gemini billing and limits: loading…</div>
<div class="line" id="svc-ext">Calls from unknown extension IDs: loading…</div>
</div>
<h2>Payments</h2>
<div class="pay">
<div class="line" id="pay-setup">Setup check: asking Dodo…</div>
<div class="line" id="pay-hooks">Webhooks: loading…</div>
<div class="line" id="pay-unlinked">Paid but not linked: asking Dodo…</div>
</div>
<h2>Last 30 days</h2>
<div class="tbl"><table><thead><tr><th>Day</th><th>Gemini calls</th><th>Cache hits</th><th>Free credits</th><th>Paid credits</th><th>Tokens in</th><th>Tokens out</th><th>Cost</th></tr></thead>
<tbody id="rows"></tbody></table></div>
<p class="foot" id="foot"></p>
</div><script>
const q = new URLSearchParams(location.search).get('k');
const pct = (h, c) => (h + c) === 0 ? 0 : Math.round(h / (h + c) * 100);
const money = n => '$' + n.toFixed(2);
const k = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n);
// Everything from Dodo or a customer is text, never markup.
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ago = iso => {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? 'just now' : m < 90 ? m + ' min ago' : m < 48 * 60 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' days ago';
};
const api = (path, opts) => fetch(path + (path.includes('?') ? '&' : '?') + 'k=' + encodeURIComponent(q), opts)
  .then(r => r.json().catch(() => Promise.reject(r.status)).then(d => (r.ok || d.reason ? d : Promise.reject(r.status))));
const setLine = (id, cls, html) => { const el = document.getElementById(id); el.className = 'line ' + cls; el.innerHTML = html; };
const list = items => '<ul>' + items.map(t => '<li>' + esc(t) + '</li>').join('') + '</ul>';

api('/admin/dodo-check').then(d => {
  const notes = (d.webhook && d.webhook.notes) || [];
  setLine('pay-setup', d.problems.length ? 'bad' : 'good',
    '<b class="h">Setup check (' + esc(d.mode) + ' mode): ' + (d.problems.length ? d.problems.length + ' to fix' : 'nothing to fix') + '</b>' +
    (d.problems.length ? list(d.problems) : '') +
    (notes.length ? '<div class="note">Worth a look:' + list(notes) + '</div>' : ''));
}).catch(e => setLine('pay-setup', 'bad', '<b class="h">Setup check could not run</b> (' + esc(e) + ')'));

function paintHooks(p) {
  if (!p || !p.ready) {
    return setLine('pay-hooks', 'bad', '<b class="h">Payment tracking is not set up yet.</b> Run the 0010 database step in SETUP.md (Operations).');
  }
  const bits = [
    'Last webhook from Dodo: <b>' + ago(p.lastWebhook && p.lastWebhook.at) + '</b>' +
      (p.lastWebhook ? ' (' + esc(p.lastWebhook.what) + ')' : ''),
    'Last purchase linked to an account: <b>' + ago(p.lastLinked && p.lastLinked.at) + '</b>' +
      (p.lastLinked ? ' (by ' + esc(p.lastLinked.what) + ')' : ''),
  ];
  let warn = false;
  if (p.lastLinked && p.lastLinked.what !== 'webhook' && p.lastLinked.what !== 'admin') {
    // The backup check can beat a working webhook by a few seconds; the
    // webhook then corrects this line. Only a label that stays is a problem.
    if (Date.now() - Date.parse(p.lastLinked.at) > 10 * 60000) {
      warn = true;
      bits.push('<span class="note">The last purchase was found by the backup check, not the webhook: the webhook may not be delivering. Run the setup check above and look at Dodo → Webhooks → Logs.</span>');
    } else {
      bits.push('<span class="note">Found by the backup check moments ago. If the webhook works it arrives within a few minutes and this line changes to "by webhook".</span>');
    }
  }
  if (p.lastOtherBusiness) {
    // Only a fault while it is the latest word from Dodo: once this
    // business's own webhooks arrive after it, the secret has been fixed.
    const at = Date.parse(p.lastOtherBusiness.at);
    if (!p.lastWebhook || at >= Date.parse(p.lastWebhook.at)) {
      warn = true;
      bits.push('<span class="note">Webhooks signed for another Dodo business arrived ' + ago(p.lastOtherBusiness.at) + '. The server refuses them, so Dodo shows them as failed and keeps retrying for about a day. ' +
        'To fix: check that DODO_BUSINESS_ID in worker/wrangler.toml and the webhook signing secret (DODO_WEBHOOK_SECRET) are for the same Dodo mode (test or live), and deploy. ' +
        'Then, on Dodo&#39;s webhook page, use Recover failed messages.</span>');
    } else if (Date.now() - at < 7 * 86400000) {
      bits.push('<span class="note">Webhooks for another Dodo business arrived ' + ago(p.lastOtherBusiness.at) + '; this business&#39;s own have arrived since, so it looks fixed.</span>');
    }
  }
  if (p.problems.length) {
    warn = true;
    bits.push('Payments that could not be linked automatically (press Dismiss once one is dealt with):<ul>' +
      p.problems.map(x => '<li data-pay="' + esc(x.payment) + '">' + esc(x.payment + ' · ' + ago(x.at) + ' · ' + x.reason) +
        (x.detail ? '<br><span class="note">' + esc(x.detail) + '</span>' : '') +
        ' <button class="act dismiss" type="button">Dismiss</button></li>').join('') + '</ul>');
  }
  // Nothing has arrived yet: not a fault before the first sale, but not
  // proof the webhook works either.
  const none = !p.lastWebhook && !warn;
  setLine('pay-hooks', warn ? 'bad' : none ? '' : 'good',
    '<b class="h">Webhooks and purchases: ' + (warn ? 'needs a look' : none ? 'no webhook has arrived yet' : 'working') + '</b><br>' + bits.join('<br>'));
}

// Counts are written at most once a minute per Worker instance, so they can
// come out low, never high: "at least".
function paintHealth(h) {
  if (!h || !h.ready) {
    const wait = '<span class="note">not recorded until the 0010 database step has run (SETUP.md, Operations).</span>';
    setLine('svc-gemini', '', '<b>Gemini billing and limits:</b> ' + wait);
    setLine('svc-ext', '', '<b>Calls from unknown extension IDs:</b> ' + wait);
    return;
  }
  const since = iso => iso ? Date.now() - Date.parse(iso) : Infinity;
  const times = n => n + (n === 1 ? ' time' : ' times');
  const g = h.geminiLimit, day = h.geminiLimitDay;
  // A new video read after the last refusal: Gemini works again. Like the
  // webhook note, the warning is only a fault while it is the latest word.
  const readSince = g && h.lastVideoRead && Date.parse(h.lastVideoRead) > Date.parse(g.at);
  if (g && since(g.at) < 86400000) {
    const today = new Date(Date.now()).toISOString().slice(0, 10);
    const n = day ? day.count : g.count;
    const when = day && day.what !== today ? 'on ' + esc(day.what) + ' (UTC)' : 'today (UTC)';
    if (readSince) {
      setLine('svc-gemini', '', '<b>Gemini billing and limits:</b> <span class="note">refused at least ' + times(n) + ' ' + when +
        ', the last ' + ago(g.at) + '. A new video was read after that (' + ago(h.lastVideoRead) + '), so it looks fixed. ' +
        'If new videos still fail now and then, check Rate limits in Google AI Studio. Gemini said: ' + esc(g.what) + '</span>');
    } else {
      setLine('svc-gemini', 'bad', '<b class="h">Gemini is refusing videos for billing or limits</b><br>' +
        'Refused at least ' + times(n) + ' ' + when + ', the last ' + ago(g.at) + '. ' +
        'Every new video fails while this lasts (videos already in the shared cache still open). ' +
        'Gemini said: <span class="note">' + esc(g.what) + '</span><br>' +
        'What to do: Check Google AI Studio → Billing (billing on, spend cap, prepaid balance) and Rate limits. ' +
        '<span class="note">Once a new video has been read, this line turns grey.</span>');
    }
  } else if (g && since(g.at) < 7 * 86400000) {
    setLine('svc-gemini', '', '<b>Gemini billing and limits:</b> <span class="note">none in the last 24 hours. The last refusal was ' +
      ago(g.at) + '. Gemini said: ' + esc(g.what) + '</span>');
  } else {
    setLine('svc-gemini', '', '<b>Gemini billing and limits:</b> <span class="note">none</span>');
  }
  const x = h.unknownExtension;
  if (x && since(x.at) < 30 * 86400000 && x.allowedNow) {
    // The server now allows that ID, so its calls work: nothing to do.
    setLine('svc-ext', '', '<b>Calls from unknown extension IDs:</b> <span class="note">the last refused call came from ' +
      esc(x.what) + ', ' + ago(x.at) + '. That ID is now in ALLOWED_EXTENSION_IDS, so its calls work and this is fixed.</span>');
  } else if (x && since(x.at) < 30 * 86400000) {
    setLine('svc-ext', 'bad', '<b class="h">Calls from an extension ID the server does not allow</b><br>' +
      'The last refused call came from <b>' + esc(x.what) + '</b>, ' + ago(x.at) + '. ' +
      'Calls from IDs not on the list were refused at least ' + times(x.count) + ' so far. Whoever uses that copy cannot read any video.<br>' +
      'If this is the store version&#39;s ID, add it to ALLOWED_EXTENSION_IDS in worker/wrangler.toml and deploy. ' +
      '<span class="note">Once that ID is allowed, this line turns grey. Otherwise it stays for 30 days after the last refused call.</span>');
  } else {
    setLine('svc-ext', '', '<b>Calls from unknown extension IDs:</b> <span class="note">none</span>');
  }
}

function paintUnlinked() {
  api('/admin/unlinked').then(d => {
    if (!d.ok) return setLine('pay-unlinked', 'bad', '<b class="h">Paid but not linked: could not ask Dodo</b> (' + esc(d.reason) + ')');
    if (!d.payments.length) return setLine('pay-unlinked', 'good', '<b class="h">Paid but not linked: none</b> in the last 30 days. Every buyer reached their account.');
    setLine('pay-unlinked', 'bad', '<b class="h">Paid but not linked: ' + d.payments.length + '</b> — these customers paid and see nothing. ' +
      'Press Link. If it says to, type the customer&#39;s Google email and press Link again.' +
      '<div class="tbl"><table class="paid"><thead><tr><th>Paid</th><th>Amount</th><th>Paid as</th><th>Checkout opened by</th><th>Why not linked</th><th></th></tr></thead><tbody>' +
      d.payments.map(p => '<tr data-pay="' + esc(p.payment) + '"><td>' + esc(ago(p.at)) + '<br><span class="note">' + esc(p.payment) + '</span></td><td>' +
        esc(p.amount + ' ' + (p.currency || '')) + (p.subscription ? '<br><span class="note">subscription</span>' : '') +
        (p.refund ? '<br><span class="note">' + esc(p.refund) + ' refund</span>' : '') +
        '</td><td>' + esc(p.buyerEmail || '—') + '</td><td>' + esc(p.checkoutAccount || '—') +
        '</td><td>' + esc(p.problem || 'not seen by the server') + (p.detail ? '<br><span class="note">' + esc(p.detail) + '</span>' : '') + '</td><td><input class="em" type="email" placeholder="Google email (if asked)" aria-label="Customer Google email">' +
        ' <button class="act" type="button">Link</button><div class="note out"></div></td></tr>').join('') +
      '</tbody></table></div>');
  }).catch(e => setLine('pay-unlinked', 'bad', '<b class="h">Paid but not linked: could not load</b> (' + esc(e) + ')'));
}

// A changed email is a new question: "Link anyway" was only for the one
// the warning named.
document.addEventListener('input', ev => {
  const tr = ev.target.closest && ev.target.closest('tr[data-pay]');
  if (!tr) return;
  const btn = tr.querySelector('button.act');
  delete btn.dataset.force;
  btn.textContent = 'Link';
  tr.querySelector('.out').textContent = '';
});

document.addEventListener('click', ev => {
  const dis = ev.target.closest('button.dismiss');
  if (dis) {
    const li = dis.closest('li');
    if (!confirm('Take payment ' + li.dataset.pay + ' off this list? Do this only once it has been dealt with (refunded, merged at Dodo, or a test purchase). Nothing changes at Dodo or in any account.')) return;
    dis.disabled = true;
    api('/admin/dismiss?pay=' + encodeURIComponent(li.dataset.pay), { method: 'POST' })
      .then(() => li.remove()).catch(e => { dis.disabled = false; dis.textContent = 'Failed (' + e + ')'; });
    return;
  }
  const btn = ev.target.closest('button.act');
  if (!btn) return;
  const tr = btn.closest('tr');
  const pay = tr.dataset.pay;
  const email = tr.querySelector('input.em').value.trim();
  const out = tr.querySelector('.out');
  const force = btn.dataset.force === email ? email : '';
  const msg = email
    ? 'Link payment ' + pay + ' to the Roughcut account ' + email + '? Their credits will show in that account.'
    : 'Link payment ' + pay + ' to the account that opened its checkout?';
  if (!confirm(msg)) return;
  btn.disabled = true;
  api('/admin/link?pay=' + encodeURIComponent(pay) + (email ? '&email=' + encodeURIComponent(email) : '') + (force ? '&force=' + encodeURIComponent(force) : ''), { method: 'POST' })
    .then(r => {
      if (r.ok) { out.textContent = r.already ? 'Already linked' + (r.account ? ' to ' + r.account : '') : 'Linked' + (r.account ? ' to ' + r.account : '') + '. The customer sees it the next time the popup or panel opens.'; return; }
      out.textContent = r.reason;
      if (r.needsForce) { btn.dataset.force = email; btn.textContent = 'Link anyway'; }
    })
    .catch(e => { out.textContent = 'Failed (' + e + ')'; })
    .finally(() => { btn.disabled = false; });
});
paintUnlinked();

fetch('/admin/stats?k=' + encodeURIComponent(q))
  .then(r => r.ok ? r.json() : Promise.reject(r.status))
  .then(d => {
    const capPct = d.today.cap ? Math.round(d.today.calls / d.today.cap * 100) : 0;
    const capClass = capPct >= 90 ? 'over' : capPct >= 60 ? 'warn' : '';
    document.getElementById('stamp').textContent =
      'month ' + d.month.key + ' · fps ' + d.fps + ' · refreshed ' + new Date().toISOString().slice(11, 16) + ' UTC';

    document.getElementById('cards').innerHTML = [
      ['Gemini calls today', d.today.calls, capClass === 'over' ? 'red' : '',
        d.today.cap ? d.today.calls + ' of ' + d.today.cap + ' cap' : 'no cap set',
        d.today.cap ? '<div class="bar"><div class="fill ' + capClass + '" style="width:' + Math.min(100, capPct) + '%"></div></div>' : ''],
      ['Cost today', money(d.today.cost), 'gold', 'from real token counts', ''],
      ['Paid credits today', d.today.paid_credits, 'em', d.today.free_credits + ' free credits used', ''],
      ['Cost this month', money(d.month.cost), '', d.month.freeUsers + ' signed-in free users this month', ''],
    ].map(([k, v, cls, note, extra]) =>
      '<div class="card"><div class="k">' + k + '</div><div class="v ' + cls + '">' + v + '</div>' +
      '<div class="n">' + note + '</div>' + extra + '</div>').join('');

    document.getElementById('rows').innerHTML = d.daily.length
      ? d.daily.map(r =>
          '<tr><td>' + r.day + '</td><td>' + r.calls + '</td><td>' + r.hits + '</td><td>' + r.free_credits +
          '</td><td>' + r.paid_credits + '</td><td>' + k(r.in_tokens) + '</td><td>' + k(r.out_tokens) +
          '</td><td>' + money(r.cost) + '</td></tr>').join('')
      : '<tr><td colspan="8" style="color:var(--dim)">No activity recorded yet.</td></tr>';

    paintHealth(d.health);
    paintHooks(d.payments);

    document.getElementById('foot').textContent =
      'All time: ' + d.allTime.calls.toLocaleString() + ' Gemini calls, ' +
      d.allTime.hits.toLocaleString() + ' served from cache (' + pct(d.allTime.hits, d.allTime.calls) + '%), ' +
      money(d.allTime.cost) + ' spent. Cost uses Gemini Flash list prices for the day: ' +
      '$0.75 / $3.75 per million tokens in / out until the end of 2026, $1.50 / $7.50 from 2027.';
  })
  .catch(e => {
    document.getElementById('stamp').className = 'err';
    document.getElementById('stamp').textContent =
      e === 404 ? 'Not found — check the k= token in the URL.' : 'Could not load stats (' + e + ').';
  });
</script></body></html>`;
