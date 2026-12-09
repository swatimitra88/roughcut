// A result as plain text, shared by the panel and the popup: a summary copied
// or downloaded from the library reads exactly like one taken from the panel.

import { MAX_VIDEO_SECONDS } from './api.js';

// 18:40, 2:26:40, as YouTube's own clock writes a time in the video.
export function fmtTime(sec) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

// 3h, 4h 17m: a rounded length for sentences, like the over-3-hours label.
function lengthLabel(sec) {
  // Rounded down, as YouTube's own clock reads: 2:26:40 is 2h 26m.
  const m = Math.floor(sec / 60);
  if (m < 60) return `${Math.max(1, m)}m`;
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

// Past three hours only the start is read: "First 3h of 4h 17m", or '' when
// the read covered it all. Without the video's length, a read that stopped at
// the three-hour mark means the video went on past it.
export function coverageText(coveredSec, lengthSec) {
  if (!(coveredSec > 0)) return '';
  const partial = lengthSec ? lengthSec > coveredSec + 60 : coveredSec >= MAX_VIDEO_SECONDS - 60;
  if (!partial) return '';
  return `First ${lengthLabel(coveredSec)} of ${lengthSec ? lengthLabel(lengthSec) : 'this video'}`;
}

export function formatSummaryText(s) {
  const takeaways = Array.isArray(s.takeaways) ? s.takeaways : [];
  return `KEY TAKEAWAYS\n${takeaways.map(t => `• ${t}`).join('\n')}\n\nSUMMARY\n${s.fullSummary || ''}`;
}

export function formatChaptersText(chapters) {
  return `CHAPTERS\n${chapters.map(c => `${fmtTime(c.startSec)}  ${c.title}${c.detail ? `\n  ${c.detail}` : ''}`).join('\n\n')}`;
}

export function formatClipsText(clips) {
  return `CLIP MOMENTS\n${clips.map(c => `${fmtTime(c.startSec)} – ${fmtTime(c.endSec)}\nHook: ${c.hook}\nCaption: ${c.caption}\nWhy: ${c.why}`).join('\n\n')}`;
}
