const MODEL = 'gemini-3.7-flash';

// Google sheds load per model: in testing 3.6 and 3.8 were both returning
// "high demand" 503s while 3.7 served normally. Same price and token rate
// across all three, so falling through costs nothing and keeps the product up.
const MODEL_CHAIN = ['gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.6-flash'];
const CAPACITY_STATUSES = new Set([429, 503]);
const CACHE_VERSION = 'v2';
const FREE_PER_MONTH = 5;
const IP_PER_MONTH = FREE_PER_MONTH * 6;

// Every other limit here counts calls, but a call's cost scales with the length
// of an attacker-chosen video. Analysing a bounded window at low media
// resolution is what keeps a call-count cap equivalent to a spend cap.
const MAX_VIDEO_SECONDS = 1800;

// A weak clip costs the user more than a missing one: they cut it, post it, and
// it flops. Below this the model's own confidence says it is not worth shipping.
const CLIP_SCORE_FLOOR = 60;

const SUMMARY_TTL = 60 * 60 * 24 * 90;
const INFLIGHT_TTL = 180;
const WAIT_TOTAL_MS = 30000;
const WAIT_STEP_MS = 1500;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

// Frames sampled per second. Audio is tokenized separately and is fixed, so
// this is the only lever on the per-video cost that does not drop the speech.
const VIDEO_FPS = 1;

// Admin-only: lets the measurement endpoints compare models without a deploy.
const TEST_MODELS = new Set(['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash']);
const pickModel = (m) => (TEST_MODELS.has(m) ? m : null);

const ANALYSIS_PROMPT = `Watch this video and analyze it. Return one JSON object containing all of the following.

SUMMARY
- takeaways: 3-5 key points, each under 20 words
- fullSummary: 100-150 words summarizing the video, plain text
- videoType: one of tutorial, lecture, interview, news, entertainment, other

CHAPTERS
- chapters: 4-8 sections covering the whole video, in order, without overlaps. Each has startSec and endSec in seconds from the start, a title of 3-6 words naming what the section covers, and detail: one sentence on what is actually said or shown.

CLIPS
- clips: moments that would work as standalone short-form clips for TikTok, Reels or YouTube Shorts, best first. Each has startSec and endSec (aim for 20-60 seconds), hook (the opening line of the clip, under 12 words — the words that open it, not a description of it), caption (under 150 characters, no hashtags), why (one sentence on why it works standalone), and score (0-100 confidence it would perform).
  Hold a real bar. Two strong clips beat five mediocre ones, and an empty array is the right answer when nothing genuinely stands alone. Only include a clip that makes sense to someone who has not seen the rest of the video, and score honestly rather than generously.`;

const TIMED = (props, required) => ({
  type: 'array',
  items: { type: 'object', properties: props, required },
});

const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    takeaways: { type: 'array', items: { type: 'string' } },
    fullSummary: { type: 'string' },
    videoType: { type: 'string' },
    chapters: TIMED(
      { startSec: { type: 'number' }, endSec: { type: 'number' }, title: { type: 'string' }, detail: { type: 'string' } },
      ['startSec', 'endSec', 'title', 'detail']),
    clips: TIMED(
      { startSec: { type: 'number' }, endSec: { type: 'number' }, hook: { type: 'string' },
        caption: { type: 'string' }, why: { type: 'string' }, score: { type: 'number' } },
      ['startSec', 'endSec', 'hook', 'caption', 'why', 'score']),
  },
  required: ['takeaways', 'fullSummary', 'videoType', 'chapters', 'clips'],
};

// The three feature routes are views over one analysis: whichever is asked for
// first pays for the video once, and the other two are then cache hits.
const KIND_BY_PATH = {
  '/v1/analyze': 'analyze',
  '/v1/summarize': 'analyze',
  '/v1/chapters': 'analyze',
  '/v1/clips': 'analyze',
  '/v1/synthesize': 'synthesize',
};

function hotspotSpans(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(h => h && Number.isFinite(h.startSec) && Number.isFinite(h.endSec))
    .slice(0, 5)
    .map(h => [
      Math.max(0, Math.min(MAX_VIDEO_SECONDS, Math.round(h.startSec))),
      Math.max(0, Math.min(MAX_VIDEO_SECONDS, Math.round(h.endSec))),
    ])
    .filter(([a, b]) => b > a);
}

function hotspotLine(spans) {
  if (!spans.length) return '';
  return `\n\nViewers rewatch these moments most (seconds): ${spans.map(([a, b]) => `${a}-${b}`).join(', ')}.\nTreat them as evidence of what lands. Do not force a clip around one that has no self-contained idea.`;
}

const overlaps = (clip, spans) =>
  spans.some(([a, b]) => Math.min(clip.endSec, b) - Math.max(clip.startSec, a) > 0);

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') return preflight(origin, env);

    const url = new URL(request.url);

    if (url.pathname === '/admin' || url.pathname === '/admin/stats' || url.pathname === '/admin/count' || url.pathname === '/admin/trial') {
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const token = env.ADMIN_TOKEN;
      // No secret configured means no admin surface at all, rather than an open one.
      if (!token || url.searchParams.get('k') !== token) {
        return new Response('Not found', { status: 404 });
      }
      if (url.pathname === '/admin/trial') {
        const v = url.searchParams.get('v') || '';
        const fps = Number(url.searchParams.get('fps')) || VIDEO_FPS;
        if (!VIDEO_ID_RE.test(v)) return new Response('bad v', { status: 400 });
        const meter = {};
        const started = Date.now();
        try {
          const result = await callGemini(`https://www.youtube.com/watch?v=${v}`, env.GEMINI_API_KEY,
            'analyze', '', [], meter, fps, pickModel(url.searchParams.get('model')));
          return new Response(JSON.stringify({ videoId: v, fps, model: pickModel(url.searchParams.get('model')), ms: Date.now() - started, usage: meter, result }),
            { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
        } catch (err) {
          return new Response(JSON.stringify({ videoId: v, fps, error: err.message, usage: meter }),
            { status: 502, headers: { 'content-type': 'application/json' } });
        }
      }
      if (url.pathname === '/admin/count') {
        const v = url.searchParams.get('v') || '';
        const end = Math.min(MAX_VIDEO_SECONDS, Math.max(1, Number(url.searchParams.get('end')) || MAX_VIDEO_SECONDS));
        if (!VIDEO_ID_RE.test(v)) return new Response('bad v', { status: 400 });
        return new Response(JSON.stringify({ videoId: v, endSec: end, ...(await countVideoTokens(v, end, env.GEMINI_API_KEY, Number(url.searchParams.get('fps')) || null, pickModel(url.searchParams.get('model')))) }),
          { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
      }
      return url.pathname === '/admin'
        ? new Response(DASHBOARD_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
        : await statsJson(env);
    }

    if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405, origin, env);

    const kind = KIND_BY_PATH[url.pathname];
    if (!kind) return json({ error: 'NOT_FOUND' }, 404, origin, env);
    // Origin is a CORS control, not authentication: it stops a malicious page
    // driving a victim's browser here, but any non-browser client sets it at
    // will. Everything past this point assumes the caller is unauthenticated.
    if (!allowedOrigin(origin, env)) return json({ error: 'FORBIDDEN_ORIGIN' }, 403, origin, env);

    const clientIp = request.headers.get('CF-Connecting-IP');
    // Cloudflare's edge always sets this. Its absence means we cannot attribute
    // the request to anyone, and bucketing those together under one key would
    // hand every such caller a shared, unbounded allowance.
    if (!clientIp) return json({ error: 'MISSING_CLIENT_IP' }, 400, origin, env);

    if (!await underEdgeLimit(env, clientIp)) {
      return json({ error: 'RATE_LIMITED' }, 429, origin, env, { 'Retry-After': '60' });
    }

    try {
      // Placed after the origin check, the client-IP requirement and the edge
      // throttle — every path that spends a model call must clear all three.
      return kind === 'synthesize'
        ? await handleSynthesize(request, env, origin, clientIp)
        : await handleSummarize(request, env, ctx, origin, clientIp, kind);
    } catch (err) {
      console.error(kind + ' failed', err && err.message);
      return upstreamResponse(err, origin, env);
    }
  },
};

async function handleSummarize(request, env, ctx, origin, clientIp, kind) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'BAD_REQUEST' }, 400, origin, env);

  const { videoId, installId } = body;

  // The client never supplies the URL we fetch. It supplies an ID we validate,
  // and we build the URL ourselves — otherwise this endpoint becomes a way to
  // spend our Gemini quota on arbitrary media.
  if (typeof videoId !== 'string' || !VIDEO_ID_RE.test(videoId)) {
    return json({ error: 'BAD_VIDEO_ID' }, 400, origin, env);
  }
  if (typeof installId !== 'string' || installId.length < 16 || installId.length > 64) {
    return json({ error: 'BAD_INSTALL_ID' }, 400, origin, env);
  }

  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
  // Replay data is public and identical for every viewer of a video, so
  // whichever request arrives first supplies it and the result is shared.
  const spans = hotspotSpans(body.hotspots);
  const extra = hotspotLine(spans);
  const cacheKey = `${kind}:${CACHE_VERSION}:${MODEL}:f${VIDEO_FPS}:${videoId}`;
  const inflightKey = `inflight:${cacheKey}`;

  // Cache hits cost us nothing, so they are free and never touch quota. They
  // also do no database work, so flooding this path is not itself a bill.
  const cached = await env.CACHE.get(cacheKey, 'json');
  if (cached) {
    ctx.waitUntil(bumpHit(env).catch(e => console.error('hit counter failed', e && e.message)));
    return json({ ...cached, fromCache: true }, 200, origin, env);
  }

  // Single-flight. Without it, every concurrent viewer of one newly-popular
  // video is a separate paid call for the same summary, which is the opposite
  // of the shared-cache economics. KV is eventually consistent, so this narrows
  // the herd rather than eliminating it; the quota reservations below are what
  // actually bound the damage.
  if (await env.CACHE.get(inflightKey)) {
    const settled = await waitForCache(env, cacheKey);
    if (settled) return json({ ...settled, fromCache: true }, 200, origin, env);
    return json({ error: 'IN_PROGRESS' }, 503, origin, env, { 'Retry-After': '20' });
  }
  await env.CACHE.put(inflightKey, '1', { expirationTtl: INFLIGHT_TTL });

  try {
    return await reserveAndSummarize(env, ctx, origin, { videoUrl, cacheKey, installId, clientIp, kind, extra, spans });
  } finally {
    ctx.waitUntil(
      env.CACHE.delete(inflightKey).catch(e => console.error('inflight release failed', e && e.message))
    );
  }
}

async function reserveAndSummarize(env, ctx, origin, { videoUrl, cacheKey, installId, clientIp, kind, extra, spans }) {
  const cap = dailyCap(env);
  if (cap === null) {
    console.error('DAILY_CALL_CAP missing or unusable — refusing to spend');
    return json({ error: 'CAPACITY' }, 503, origin, env);
  }

  const day = dayKey();
  const installKey = `install:${installId}`;
  const ipCounterKey = `ip:${await hashIp(clientIp, env)}`;

  // Each counter is claimed with a single conditional statement BEFORE the paid
  // call, and the statement's own success is the gate. Reading a count, then
  // spending, then recording the spend let every request in a concurrent burst
  // observe the same pre-burst value and sail past every limit at once.
  if (!await reserveDaily(env, day, cap)) {
    return json({ error: 'CAPACITY' }, 503, origin, env);
  }

  const installCount = await reserve(env, installKey, FREE_PER_MONTH);
  if (installCount === null) {
    await release([() => refundDaily(env, day)]);
    return json({ error: 'LIMIT_REACHED', remaining: 0 }, 429, origin, env);
  }

  const ipCount = await reserve(env, ipCounterKey, IP_PER_MONTH);
  if (ipCount === null) {
    await release([() => refund(env, installKey), () => refundDaily(env, day)]);
    // Deliberately not LIMIT_REACHED: this caller's own quota is untouched,
    // they just share an egress IP with heavy neighbours. Reporting it as a
    // spent free tier shows a first-time user on office NAT a paywall.
    return json(
      { error: 'RATE_LIMITED_NETWORK', remaining: Math.max(0, FREE_PER_MONTH - installCount + 1) },
      429, origin, env, { 'Retry-After': '3600' }
    );
  }

  let result;
  const meter = { in: 0, out: 0 };
  try {
    result = await callGemini(videoUrl, env.GEMINI_API_KEY, kind, extra, spans, meter);
    ctx.waitUntil(recordTokens(env, day, meter).catch(e => console.error('token record failed', e && e.message)));
  } catch (err) {
    // A billed failure still cost tokens, so it is counted even though no result came back.
    if (err.billed) ctx.waitUntil(recordTokens(env, day, meter).catch(() => {}));
    // Google bills a 200 even when its body is unusable, so only failures that
    // happened before we were charged are refunded. Refunding a truncated or
    // safety-blocked response would turn those videos into a free-call loop.
    if (!err.billed) {
      await release([
        () => refund(env, installKey),
        () => refund(env, ipCounterKey),
        () => refundDaily(env, day),
      ]);
    }
    throw err;
  }

  ctx.waitUntil(
    env.CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: SUMMARY_TTL })
      .catch(e => console.error('cache write failed', e && e.message))
  );

  return json(
    { ...result, remaining: Math.max(0, FREE_PER_MONTH - installCount) },
    200, origin, env
  );
}

// Text-only, so no video is processed and this is far cheaper than the others.
// It still reserves quota because it is a paid model call.
async function handleSynthesize(request, env, origin, clientIp) {
  const body = await request.json().catch(() => null);
  if (!body) return json({ error: 'BAD_REQUEST' }, 400, origin, env);

  const { installId, entries } = body;
  if (typeof installId !== 'string' || installId.length < 16 || installId.length > 64) {
    return json({ error: 'BAD_INSTALL_ID' }, 400, origin, env);
  }
  if (!Array.isArray(entries) || entries.length < 2 || entries.length > 12) {
    return json({ error: 'NEED_TWO_VIDEOS' }, 400, origin, env);
  }

  const cap = dailyCap(env);
  if (cap === null) return json({ error: 'CAPACITY' }, 503, origin, env);
  if (!await underEdgeLimit(env, ipBucket(clientIp))) {
    return json({ error: 'RATE_LIMITED' }, 429, origin, env, { 'Retry-After': '60' });
  }

  const day = dayKey();
  if (!await reserveDaily(env, day, cap)) return json({ error: 'CAPACITY' }, 503, origin, env);

  const installKey = `install:${installId}`;
  const installCount = await reserve(env, installKey, FREE_PER_MONTH);
  if (installCount === null) {
    await release([() => refundDaily(env, day)]);
    return json({ error: 'LIMIT_REACHED', remaining: 0 }, 429, origin, env);
  }

  // Every field is truncated and re-serialised here, so the prompt shape is
  // ours no matter what the client sent.
  const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
  const sources = entries.map((e, i) => {
    const tk = Array.isArray(e?.summary?.takeaways) ? e.summary.takeaways.slice(0, 6) : [];
    return [
      `[${i}] ${clip(e?.title, 160)}`,
      ...tk.map(t => `  - ${clip(t, 200)}`),
      `  Summary: ${clip(e?.summary?.fullSummary, 1200)}`,
    ].join('\n');
  }).join('\n\n');

  try {
    const meter = { in: 0, out: 0 };
    const out = await callGeminiText(SYNTH_PROMPT(entries.length) + '\n\nSOURCES:\n' + sources, env.GEMINI_API_KEY, meter);
    await recordTokens(env, day, meter).catch(e => console.error('token record failed', e && e.message));
    return json({ synthesis: out, remaining: Math.max(0, FREE_PER_MONTH - installCount) }, 200, origin, env);
  } catch (err) {
    if (!err.billed) await release([() => refund(env, installKey), () => refundDaily(env, day)]);
    throw err;
  }
}

const SYNTH_PROMPT = (n) => `You are given summaries of ${n} videos someone collected while learning a topic. Build the consolidated picture across all of them.

Return JSON with:
- overview: 120-180 words describing what someone who watched all of these would now understand. Write the synthesis itself, not a description of the sources.
- themes: 3-6 ideas recurring across MULTIPLE videos. Each needs a title (under 8 words), a detail sentence, and sources as the [index] numbers it draws on. Only include an idea at least two sources support.
- conflicts: places where sources genuinely disagree. Give the topic, what the disagreement is, and source indexes. Empty array if they broadly agree — do not manufacture conflict.
- gaps: 2-4 things a learner would still be missing.`;

const SYNTH_SCHEMA = {
  type: 'object',
  properties: {
    overview: { type: 'string' },
    themes: { type: 'array', items: { type: 'object',
      properties: { title: { type: 'string' }, detail: { type: 'string' }, sources: { type: 'array', items: { type: 'number' } } },
      required: ['title', 'detail', 'sources'] } },
    conflicts: { type: 'array', items: { type: 'object',
      properties: { topic: { type: 'string' }, detail: { type: 'string' }, sources: { type: 'array', items: { type: 'number' } } },
      required: ['topic', 'detail', 'sources'] } },
    gaps: { type: 'array', items: { type: 'string' } },
  },
  required: ['overview', 'themes', 'conflicts', 'gaps'],
};

async function callGeminiText(prompt, apiKey, meter = null) {
  const body = JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 4096,
          responseMimeType: 'application/json', responseSchema: SYNTH_SCHEMA },
      });
  let res;
  for (const m of MODEL_CHAIN) {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    if (!CAPACITY_STATUSES.has(res.status)) break;
    console.error('gemini capacity (synthesis)', m, res.status, 'trying next model');
  }
  if (!res.ok) {
    console.error('gemini text error', res.status);
    throw upstreamError(`GEMINI_${res.status}`, res.status === 200);
  }
  const data = await res.json();
  readUsage(data, meter);
  const candidate = data && data.candidates && data.candidates[0];
  const finish = candidate && candidate.finishReason;

  // Without this the truncated JSON falls through to JSON.parse and surfaces as
  // a parse error, which hides the real cause: the answer was cut off mid-write.
  if (finish === 'MAX_TOKENS') throw upstreamError('TRUNCATED_RESPONSE', true);

  const raw = candidate?.content?.parts?.[0]?.text;
  if (!raw) throw upstreamError(finish ? `EMPTY_RESPONSE_${finish}` : 'EMPTY_RESPONSE', true);
  try { return JSON.parse(raw); } catch { throw upstreamError('BAD_JSON', true); }
}

async function waitForCache(env, cacheKey) {
  const deadline = Date.now() + WAIT_TOTAL_MS;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, WAIT_STEP_MS));
    const hit = await env.CACHE.get(cacheKey, 'json');
    if (hit) return hit;
  }
  return null;
}

// ── Gemini ───────────────────────────────────────────────────────────────────

async function callGemini(videoUrl, apiKey, kind, extra, spans = [], meter = null, fps = VIDEO_FPS, model = null) {
  // An explicit model is for measurement and must not silently switch.
  const chain = model ? [model] : MODEL_CHAIN;
  const body = JSON.stringify({
      contents: [{
        parts: [
          { text: ANALYSIS_PROMPT + (extra || '') },
          {
            fileData: { mimeType: 'video/mp4', fileUri: videoUrl },
            videoMetadata: { startOffset: '0s', endOffset: `${MAX_VIDEO_SECONDS}s`, fps },
          },
        ],
      }],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 8192,
        mediaResolution: 'MEDIA_RESOLUTION_LOW',
        responseMimeType: 'application/json',
        responseSchema: ANALYSIS_SCHEMA,
      },
    });

  let res, used;
  for (const m of chain) {
    used = m;
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    if (!CAPACITY_STATUSES.has(res.status)) break;
    console.error('gemini capacity', m, res.status, 'trying next model');
  }
  if (meter) meter.model = used;

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    // Never surface the upstream body — it can echo the key back.
    console.error('gemini error', res.status, detail.slice(0, 400));
    throw upstreamError(`GEMINI_${res.status}`, false);
  }

  // Past this point Google has charged us regardless of what comes back.
  const data = await res.json().catch(() => null);
  readUsage(data, meter);
  const candidate = data && data.candidates && data.candidates[0];
  const finish = candidate && candidate.finishReason;

  if (finish === 'MAX_TOKENS') throw upstreamError('TRUNCATED_RESPONSE', true);

  const raw = candidate && candidate.content && candidate.content.parts
    && candidate.content.parts[0] && candidate.content.parts[0].text;
  if (!raw) throw upstreamError(finish ? `EMPTY_RESPONSE_${finish}` : 'EMPTY_RESPONSE', true);

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw upstreamError('BAD_JSON', true);
  }
  return shapeAnalysis(parsed, spans);
}

// Only the summary is mandatory: a video can honestly have no clip-worthy
// moment, and one malformed chapter should not throw away a paid-for summary.
function shapeAnalysis(parsed, spans) {
  if (!Array.isArray(parsed.takeaways) || typeof parsed.fullSummary !== 'string') {
    throw upstreamError('BAD_SHAPE', true);
  }

  // Timed results are clamped to the window actually analysed, so a
  // hallucinated timestamp cannot send the player past the end of the clip.
  const timed = (arr) => (Array.isArray(arr) ? arr : [])
    .filter(x => x && Number.isFinite(x.startSec) && Number.isFinite(x.endSec) && x.endSec > x.startSec)
    .map(x => ({
      ...x,
      startSec: Math.max(0, Math.min(MAX_VIDEO_SECONDS, x.startSec)),
      endSec: Math.max(0, Math.min(MAX_VIDEO_SECONDS, x.endSec)),
    }));

  return {
    summary: {
      takeaways: parsed.takeaways.slice(0, 5).map(String),
      fullSummary: parsed.fullSummary,
      videoType: typeof parsed.videoType === 'string' ? parsed.videoType : 'other',
    },
    chapters: timed(parsed.chapters).sort((a, b) => a.startSec - b.startSec).slice(0, 8),
    // Replay-backed clips sit on a section viewers actually rewound to — evidence
    // the model cannot produce on its own — so they earn a lower bar and sort first.
    clips: timed(parsed.clips)
      .map(c => ({ ...c, replayBacked: overlaps(c, spans) }))
      .filter(c => c.replayBacked || (c.score || 0) >= CLIP_SCORE_FLOOR)
      .sort((a, b) => (b.replayBacked === a.replayBacked
        ? (b.score || 0) - (a.score || 0)
        : (b.replayBacked ? 1 : -1)))
      .slice(0, 5),
  };
}

function upstreamError(message, billed) {
  const err = new Error(message);
  err.billed = billed;
  return err;
}

// Codes safe to name to the caller. Everything else collapses to UPSTREAM_FAILED
// so no detail about the provider or the key can leak through an error body.
const CLIENT_SAFE_ERRORS = new Set(['TRUNCATED_RESPONSE', 'BAD_SHAPE', 'BAD_JSON', 'EMPTY_RESPONSE']);

function upstreamResponse(err, origin, env) {
  const code = err && err.message;
  const safe = CLIENT_SAFE_ERRORS.has(code) ? code : 'UPSTREAM_FAILED';
  return json({ error: safe }, 502, origin, env);
}

// ── Admin ────────────────────────────────────────────────────────────────────

// Rough per-call figure for video analysis; text synthesis is far cheaper, so
// this reads as an upper bound rather than a bill.
const EST_COST_PER_CALL = 0.006;

async function statsJson(env) {
  const [daily, installs, totals] = await Promise.all([
    env.DB.prepare('SELECT day, calls, hits FROM daily_spend ORDER BY day DESC LIMIT 30').all(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM usage WHERE key LIKE 'install:%' AND key LIKE '%' || ?1").bind(monthKey()).first(),
    env.DB.prepare('SELECT SUM(calls) AS calls, SUM(hits) AS hits FROM daily_spend').first(),
  ]);

  const rows = (daily.results || []).map(r => ({ day: r.day, calls: r.calls || 0, hits: r.hits || 0 }));
  const today = rows.find(r => r.day === dayKey()) || { calls: 0, hits: 0 };
  const cap = dailyCap(env);

  return new Response(JSON.stringify({
    today: { ...today, cap, costEstimate: +(today.calls * EST_COST_PER_CALL).toFixed(2) },
    month: {
      installs: installs ? installs.n : 0,
      key: monthKey(),
    },
    allTime: {
      calls: (totals && totals.calls) || 0,
      hits: (totals && totals.hits) || 0,
      costEstimate: +(((totals && totals.calls) || 0) * EST_COST_PER_CALL).toFixed(2),
    },
    daily: rows,
    freePerMonth: FREE_PER_MONTH,
    estCostPerCall: EST_COST_PER_CALL,
  }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

// ── Counters (D1) ────────────────────────────────────────────────────────────

function monthKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function dayKey() {
  return new Date().toISOString().slice(0, 10);
}

function dailyCap(env) {
  const cap = Number(env.DAILY_CALL_CAP);
  // Fail closed. A missing or malformed value used to read as "no cap at all",
  // so one bad deploy silently removed the only global bound on spend.
  return Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : null;
}

// Returns the caller's new count, or null when the limit was already reached.
// The conditional upsert makes claiming the slot and checking the limit one
// indivisible step, so concurrent callers cannot all win the same slot.
async function reserve(env, prefix, limit) {
  const row = await env.DB.prepare(
    `INSERT INTO usage (key, count, updated_at) VALUES (?1, 1, ?2)
     ON CONFLICT(key) DO UPDATE SET count = count + 1, updated_at = ?2
     WHERE usage.count < ?3
     RETURNING count`
  ).bind(`${prefix}:${monthKey()}`, Date.now(), limit).first();
  return row ? row.count : null;
}

async function refund(env, prefix) {
  await env.DB.prepare('UPDATE usage SET count = count - 1, updated_at = ? WHERE key = ? AND count > 0')
    .bind(Date.now(), `${prefix}:${monthKey()}`).run();
}

async function reserveDaily(env, day, cap) {
  const row = await env.DB.prepare(
    `INSERT INTO daily_spend (day, calls) VALUES (?1, 1)
     ON CONFLICT(day) DO UPDATE SET calls = calls + 1
     WHERE daily_spend.calls < ?2
     RETURNING calls`
  ).bind(day, cap).first();
  return Boolean(row);
}

// Thinking tokens are billed at the output rate, so they are counted as output.
function readUsage(data, meter) {
  const u = data && data.usageMetadata;
  if (!u || !meter) return;
  meter.in = u.promptTokenCount || 0;
  meter.visible = u.candidatesTokenCount || 0;
  meter.thoughts = u.thoughtsTokenCount || 0;
  meter.out = meter.visible + meter.thoughts;
}

async function recordTokens(env, day, meter) {
  if (!meter || (!meter.in && !meter.out)) return;
  await env.DB.prepare(
    `INSERT INTO daily_spend (day, calls, in_tokens, out_tokens) VALUES (?1, 0, ?2, ?3)
     ON CONFLICT(day) DO UPDATE SET in_tokens = in_tokens + ?2, out_tokens = out_tokens + ?3`
  ).bind(day, meter.in, meter.out).run();
}

// Free: Gemini's countTokens reports what a request would cost without running it.
async function countVideoTokens(videoId, endSec, apiKey, fps, model = MODEL) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:countTokens?key=${apiKey}`,
    { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ generateContentRequest: {
        model: `models/${model}`,
        contents: [{ parts: [
          { text: ANALYSIS_PROMPT },
          { fileData: { mimeType: 'video/mp4', fileUri: `https://www.youtube.com/watch?v=${videoId}` },
            videoMetadata: { startOffset: '0s', endOffset: `${endSec}s`, ...(fps ? { fps } : {}) } },
        ] }],
        generationConfig: { mediaResolution: 'MEDIA_RESOLUTION_LOW' },
      } }) }
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return { error: res.status };
  return { totalTokens: body.totalTokens, byModality: body.promptTokensDetails || null };
}

async function bumpHit(env) {
  await env.DB.prepare(
    `INSERT INTO daily_spend (day, calls, hits) VALUES (?1, 0, 1)
     ON CONFLICT(day) DO UPDATE SET hits = hits + 1`
  ).bind(dayKey()).run();
}

async function refundDaily(env, day) {
  await env.DB.prepare('UPDATE daily_spend SET calls = calls - 1 WHERE day = ? AND calls > 0')
    .bind(day).run();
}

// A refund that throws must not mask the original failure, and a failed refund
// only ever over-counts — which costs a user a call, not the owner a bill.
async function release(fns) {
  const results = await Promise.allSettled(fns.map(fn => fn()));
  for (const r of results) {
    if (r.status === 'rejected') console.error('refund failed', r.reason && r.reason.message);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function underEdgeLimit(env, ip) {
  if (!env.RATE_LIMITER) {
    console.error('RATE_LIMITER binding missing — edge throttle disabled');
    return true;
  }
  const { success } = await env.RATE_LIMITER.limit({ key: ip });
  return success;
}

function allowlist(env) {
  return String(env.ALLOWED_EXTENSION_IDS || '')
    .split(',').map(s => s.trim()).filter(Boolean)
    .map(id => `chrome-extension://${id}`);
}

function allowedOrigin(origin, env) {
  return allowlist(env).includes(origin);
}

// Raw IPs are never stored — only a salted hash, and only as a rate-limit key.
async function hashIp(ip, env) {
  const data = new TextEncoder().encode(`${env.IP_SALT || 'salt'}:${ipBucket(ip)}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
}

// ISPs delegate a whole /64 to a single customer, so keying on the full IPv6
// address let one household mint unlimited fresh quota buckets for free.
function ipBucket(ip) {
  if (!ip.includes(':')) return ip;
  const bare = ip.split('%')[0];
  const [head, tail] = bare.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? null : (tail ? tail.split(':') : []);
  const groups = t === null ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  if (groups.length < 4) return bare;
  return groups.slice(0, 4).map(g => (parseInt(g, 16) || 0).toString(16)).join(':');
}

function corsHeaders(origin, env) {
  if (!allowedOrigin(origin, env)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function preflight(origin, env) {
  if (!allowedOrigin(origin, env)) return new Response(null, { status: 403 });
  return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
}

function json(payload, status, origin, env, extra) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...corsHeaders(origin, env), ...(extra || {}) },
  });
}

// ── Dashboard ────────────────────────────────────────────────────────────────
// Served from the Worker rather than a static host because it has to reach D1,
// and because gating it on the same secret keeps spend data off the open web.
const DASHBOARD_HTML = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Roughcut — consumption</title>
<style>
:root{--bg:#0A0E0C;--surf:#121815;--line:#26332D;--hair:#1B2521;
--tx:#E6EEE9;--mut:#9AAAA2;--dim:#6C7C74;--em:#10B981;--em2:#6EE7B7;--gold:#D9B75C;--red:#E8615C;
--mono:ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--tx);
font:400 14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:860px;margin:0 auto;padding:36px 24px 80px}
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
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:right;font-family:var(--mono);font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;
color:var(--dim);padding:0 0 8px;border-bottom:1px solid var(--line)}
th:first-child,td:first-child{text-align:left}
td{padding:9px 0;border-bottom:1px solid var(--hair);text-align:right;
font-variant-numeric:tabular-nums;color:var(--mut)}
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
<table><thead><tr><th>Day</th><th>Paid calls</th><th>Cache hits</th><th>Hit rate</th><th>Est. cost</th></tr></thead>
<tbody id="rows"></tbody></table>
<p class="foot" id="foot"></p>
</div><script>
const q = new URLSearchParams(location.search).get('k');
const pct = (h, c) => (h + c) === 0 ? 0 : Math.round(h / (h + c) * 100);
const money = n => '$' + n.toFixed(2);

fetch('/admin/stats?k=' + encodeURIComponent(q))
  .then(r => r.ok ? r.json() : Promise.reject(r.status))
  .then(d => {
    const capPct = d.today.cap ? Math.round(d.today.calls / d.today.cap * 100) : 0;
    const capClass = capPct >= 90 ? 'over' : capPct >= 60 ? 'warn' : '';
    document.getElementById('stamp').textContent =
      'month ' + d.month.key + ' · refreshed ' + new Date().toISOString().slice(11, 16) + ' UTC';

    document.getElementById('cards').innerHTML = [
      ['Paid calls today', d.today.calls, capClass === 'over' ? 'red' : '',
        d.today.cap ? d.today.calls + ' of ' + d.today.cap + ' cap' : 'no cap set',
        d.today.cap ? '<div class="bar"><div class="fill ' + capClass + '" style="width:' + Math.min(100, capPct) + '%"></div></div>' : ''],
      ['Est. cost today', money(d.today.costEstimate), 'gold', 'at $' + d.estCostPerCall + '/call', ''],
      ['Cache hit rate', pct(d.allTime.hits, d.allTime.calls) + '%', 'em',
        d.allTime.hits.toLocaleString() + ' hits all time', ''],
      ['Installs this month', d.month.installs, '', d.freePerMonth + ' free each', ''],
    ].map(([k, v, cls, note, extra]) =>
      '<div class="card"><div class="k">' + k + '</div><div class="v ' + cls + '">' + v + '</div>' +
      '<div class="n">' + note + '</div>' + extra + '</div>').join('');

    document.getElementById('rows').innerHTML = d.daily.length
      ? d.daily.map(r =>
          '<tr><td>' + r.day + '</td><td>' + r.calls + '</td><td>' + r.hits + '</td><td>' +
          pct(r.hits, r.calls) + '%</td><td>' + money(r.calls * d.estCostPerCall) + '</td></tr>').join('')
      : '<tr><td colspan="5" style="color:var(--dim)">No activity recorded yet.</td></tr>';

    document.getElementById('foot').textContent =
      'All time: ' + d.allTime.calls.toLocaleString() + ' paid calls, ' +
      d.allTime.hits.toLocaleString() + ' served from cache, roughly ' +
      money(d.allTime.costEstimate) + ' spent. Cost is an upper-bound estimate — ' +
      'text-only synthesis costs far less than video analysis.';
  })
  .catch(e => {
    document.getElementById('stamp').className = 'err';
    document.getElementById('stamp').textContent =
      e === 404 ? 'Not found — check the k= token in the URL.' : 'Could not load stats (' + e + ').';
  });
</script></body></html>`;
