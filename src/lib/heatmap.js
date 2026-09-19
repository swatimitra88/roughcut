// Reads YouTube's "most replayed" heatmap (the wavy graph on the progress bar).
//
// A content script runs in an isolated world, so `window.ytInitialData` — where this data
// lives — is not readable directly. Rather than inject into the main world, we get the same
// JSON two other ways: the inline <script> tag that YouTube server-renders it into, and the
// same-origin InnerTube `next` endpoint. Both stay inside the isolated world.

const HEATMAP_MARKER_TYPE = 'MARKER_TYPE_HEATMAP';

/**
 * @returns {Promise<Array<{startSec:number,durationSec:number,intensity:number}>|null>}
 *   Markers sorted by time, or null when this video has no most-replayed data.
 */
export async function getHeatmap() {
  try {
    const videoId = currentVideoId();
    if (!videoId) return null;

    // The inline blob is free but is only written at document load. After a YouTube SPA
    // navigation it still describes the *previous* video, so it is only trusted when the
    // entity's own externalVideoId matches the video we're actually on.
    const inline = parseInlineInitialData();
    const fromInline = readEntityMarkers(inline, videoId);
    if (fromInline) return fromInline;

    const next = await fetchNext(videoId);
    const fromApi = readEntityMarkers(next, videoId);
    if (fromApi) return fromApi;

    // The legacy shape carries no video id of its own, so it is only read from the freshly
    // fetched response — reading it from the inline blob could return the previous video's.
    const fromLegacy = readLegacyMarkers(next);
    if (fromLegacy) return fromLegacy;

    return readRenderedSvg();
  } catch {
    return null;
  }
}

/**
 * Top `count` peaks, each expanded to cover its plateau so one broad hump yields one peak.
 * @returns {Array<{startSec:number,endSec:number,intensity:number}>} sorted by intensity desc.
 */
export function findPeaks(heatmap, count = 5) {
  if (!heatmap || !heatmap.length) return [];

  const taken = new Array(heatmap.length).fill(false);
  const peaks = [];

  while (peaks.length < count) {
    let best = -1;
    for (let i = 0; i < heatmap.length; i++) {
      if (!taken[i] && (best === -1 || heatmap[i].intensity > heatmap[best].intensity)) best = i;
    }
    if (best === -1) break;

    const peak = heatmap[best].intensity;
    // Walk outward while we're still on the same hump: downhill from the peak and not yet
    // dropped below PLATEAU_FLOOR of it. This merges the shoulders of a wide peak into one
    // result instead of returning several slices of the same plateau.
    const PLATEAU_FLOOR = 0.6;
    let lo = best;
    let hi = best;
    while (lo > 0 && !taken[lo - 1]
      && heatmap[lo - 1].intensity <= heatmap[lo].intensity
      && heatmap[lo - 1].intensity >= peak * PLATEAU_FLOOR) lo--;
    while (hi < heatmap.length - 1 && !taken[hi + 1]
      && heatmap[hi + 1].intensity <= heatmap[hi].intensity
      && heatmap[hi + 1].intensity >= peak * PLATEAU_FLOOR) hi++;

    const last = heatmap[hi];
    peaks.push({
      startSec: heatmap[lo].startSec,
      endSec: last.startSec + last.durationSec,
      intensity: peak,
    });

    // Claim the hump plus one marker of padding on each side so the next peak is not
    // the immediately neighbouring marker.
    for (let i = lo - 1; i <= hi + 1; i++) {
      if (i >= 0 && i < heatmap.length) taken[i] = true;
    }
  }

  return peaks;
}

/** 4:12 / 1:04:12 */
export function formatTime(sec) {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// ── Current wire format ──────────────────────────────────────────────────────
// frameworkUpdates.entityBatchUpdate.mutations[] → payload.macroMarkersListEntity.
// Per-marker fields are startMillis / durationMillis / intensityScoreNormalized. The longer
// timeRangeStartMillis / markerDurationMillis / heatMarkerIntensityScoreNormalized names are
// the pre-2023 renderer shape below — still quoted in a lot of write-ups, but not what the
// entity carries. The millis values arrive as strings.

function readEntityMarkers(data, videoId) {
  const mutations = data?.frameworkUpdates?.entityBatchUpdate?.mutations;
  if (!mutations) return null;

  for (const mutation of mutations) {
    const entity = mutation?.payload?.macroMarkersListEntity;
    if (entity?.markersList?.markerType !== HEATMAP_MARKER_TYPE) continue;
    if (videoId && entity.externalVideoId && entity.externalVideoId !== videoId) continue;

    const markers = normalize(entity.markersList.markers, (m) => ({
      startSec: Number(m.startMillis) / 1000,
      durationSec: Number(m.durationMillis) / 1000,
      intensity: Number(m.intensityScoreNormalized),
    }));
    if (markers) return markers;
  }
  return null;
}

// Pre-2023 shape, kept because it costs nothing to check on an object we already parsed.
function readLegacyMarkers(data) {
  const markersMap = data?.playerOverlays?.playerOverlayRenderer?.decoratedPlayerBarRenderer
    ?.decoratedPlayerBarRenderer?.playerBar?.multiMarkersPlayerBarRenderer?.markersMap;
  if (!markersMap) return null;

  for (const entry of markersMap) {
    const heatMarkers = entry?.value?.heatmap?.heatmapRenderer?.heatMarkers;
    if (!heatMarkers) continue;

    const markers = normalize(heatMarkers, (m) => {
      const r = m.heatMarkerRenderer;
      return {
        startSec: Number(r.timeRangeStartMillis) / 1000,
        durationSec: Number(r.markerDurationMillis) / 1000,
        intensity: Number(r.heatMarkerIntensityScoreNormalized),
      };
    });
    if (markers) return markers;
  }
  return null;
}

function normalize(rawMarkers, map) {
  if (!Array.isArray(rawMarkers) || !rawMarkers.length) return null;
  const markers = [];
  for (const raw of rawMarkers) {
    const m = map(raw);
    if (Number.isFinite(m.startSec) && Number.isFinite(m.intensity)) {
      if (!Number.isFinite(m.durationSec)) m.durationSec = 0;
      markers.push(m);
    }
  }
  if (!markers.length) return null;
  markers.sort((a, b) => a.startSec - b.startSec);
  return markers;
}

// ── Sources ──────────────────────────────────────────────────────────────────

function currentVideoId() {
  return new URL(location.href).searchParams.get('v');
}

function parseInlineInitialData() {
  for (const script of document.querySelectorAll('script')) {
    const text = script.textContent;
    if (!text || !text.includes('ytInitialData')) continue;
    const start = text.indexOf('{', text.indexOf('ytInitialData'));
    if (start === -1) continue;
    const json = sliceBalancedObject(text, start);
    if (!json) continue;
    try {
      return JSON.parse(json);
    } catch { /* try the next script tag */ }
  }
  return null;
}

// Video titles and descriptions routinely contain '};' and stray braces, so the object's end
// has to be found by counting brace depth outside of string literals rather than by regex.
function sliceBalancedObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

// Same-origin InnerTube call — always describes the video we're on, so it covers the SPA
// navigation case where the inline blob is stale. This is the same `next` endpoint yt-dlp
// falls back to when a page's embedded data is missing.
async function fetchNext(videoId) {
  const cfg = getYtCfg();
  if (!cfg.clientVersion) return null;

  const resp = await fetch('/youtubei/v1/next?prettyPrint=false', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: cfg.clientVersion,
          hl: cfg.hl || 'en',
          gl: cfg.gl || 'US',
          visitorData: cfg.visitorData || '',
        },
      },
      videoId,
    }),
  });
  if (!resp.ok) return null;
  return resp.json();
}

function getYtCfg() {
  for (const script of document.querySelectorAll('script')) {
    const m = script.textContent?.match(/ytcfg\.set\s*\((\{.+?\})\s*\)/s);
    if (!m) continue;
    try {
      const cfg = JSON.parse(m[1]);
      if (cfg.INNERTUBE_CLIENT_VERSION) {
        return {
          clientVersion: cfg.INNERTUBE_CLIENT_VERSION,
          visitorData: cfg.VISITOR_DATA,
          hl: cfg.HL,
          gl: cfg.GL,
        };
      }
    } catch { /* try the next script tag */ }
  }
  return {};
}

// Last resort: the curve the player actually drew. This is a smoothed Bézier rendering of the
// markers rather than the markers themselves, so timings are approximate — but the element
// only exists when the video has heatmap data at all.
function readRenderedSvg() {
  const path = document.querySelector('.ytp-modern-heat-map, .ytp-heat-map-path');
  const d = path?.getAttribute('d');
  const duration = document.querySelector('video')?.duration;
  if (!d || !Number.isFinite(duration) || !duration) return null;

  // The path is drawn in a 1000x100 viewBox: x is position through the video, y is inverted
  // intensity. We sample the on-curve endpoint of each cubic segment (every third point
  // after a C) plus the initial M.
  const points = [];
  const re = /([MC])([^MCZ]*)/gi;
  let m;
  while ((m = re.exec(d)) !== null) {
    const nums = m[2].trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
    if (m[1].toUpperCase() === 'M') {
      if (nums.length >= 2) points.push([nums[0], nums[1]]);
    } else {
      for (let i = 5; i < nums.length; i += 6) points.push([nums[i - 1], nums[i]]);
    }
  }
  if (points.length < 2) return null;

  const markers = points.map(([x, y], i) => {
    const next = points[i + 1];
    const startSec = Math.max(0, Math.min(1, x / 1000)) * duration;
    const endSec = next ? Math.min(1, next[0] / 1000) * duration : duration;
    return {
      startSec,
      durationSec: Math.max(0, endSec - startSec),
      intensity: Math.max(0, Math.min(1, (100 - y) / 100)),
    };
  });

  markers.sort((a, b) => a.startSec - b.startSec);
  return markers;
}
