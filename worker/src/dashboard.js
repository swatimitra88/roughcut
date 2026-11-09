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
@media(max-width:640px){.grid{grid-template-columns:1fr 1fr}}
</style></head><body><div class="wrap">
<h1>Consumption</h1>
<p class="sub" id="stamp">loading…</p>
<div class="grid" id="cards"></div>
<h2>Last 30 days</h2>
<div class="tbl"><table><thead><tr><th>Day</th><th>Gemini calls</th><th>Cache hits</th><th>Free credits</th><th>Paid credits</th><th>Tokens in</th><th>Tokens out</th><th>Cost</th></tr></thead>
<tbody id="rows"></tbody></table></div>
<p class="foot" id="foot"></p>
</div><script>
const q = new URLSearchParams(location.search).get('k');
const pct = (h, c) => (h + c) === 0 ? 0 : Math.round(h / (h + c) * 100);
const money = n => '$' + n.toFixed(2);
const k = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n);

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
