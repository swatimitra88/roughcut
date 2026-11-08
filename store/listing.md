# Chrome Web Store listing — copy-paste source

Everything the dashboard's **Store listing** and **Privacy practices** tabs ask for.
Keep this file the single source so the listing and the product never drift.

## Store listing tab

**Name** (from manifest): Roughcut — AI Video Summaries

**Summary** (from manifest, 120 chars): the `description` field in `manifest.json`.

**Category:** Productivity · **Language:** English

**Detailed description:**

```
Roughcut adds a panel to every YouTube video you watch. One click and you get:

• A summary — five key takeaways, then the full picture in plain prose.
• Chapters — the video split into sections you can click to jump straight to.
• Clips — the moments worth cutting into a short, ranked by how strong they are,
  with the segments viewers rewatch most marked.

Everything is read from the video itself by an AI model, so it works on videos
with no description, no chapters and no transcript.

Your library lives in your browser. Every summary you've made is a click away in
the popup — search it, group videos into collections, save videos to summarize
later, or combine several summaries into one overview. Export anything as text or
Markdown, or sync your whole library to a folder on your computer.

Free: 3 videos a month. Paid plans from $5/month for 20 videos, or buy 20 once
for $6 with no subscription. A video over 15 minutes counts as two. Sign in with
Google and your plan follows you to any computer.

Roughcut never downloads, stores or redistributes video. Your library is stored
only in Chrome. Read exactly what we collect at rough-cut.in/privacy.

Not affiliated with YouTube or Google.
```

**Graphics**
- Icon 128×128: `icons/icon128.png`
- Screenshots 1280×800: `store/screenshots/*.png` (captured from the real extension)
- Small promo tile 440×280: `store/promo-tile-440x280.png`

**Links** — Homepage: https://rough-cut.in · Support: support@rough-cut.in

## Privacy practices tab

**Single purpose**
```
Summarizes the YouTube video you are watching into key takeaways, clickable chapters and clip suggestions.
```

**Permission justifications**
- `storage` — keeps your library of summaries in your browser.
- `unlimitedStorage` — the library grows with every video; the default quota would silently stop saving.
- `scripting` — shows the panel in YouTube tabs that were already open when you installed, without a reload.
- `identity` — signs you in with Google when you buy a plan, so the plan works on any computer.
- Host `https://www.youtube.com/*` — the panel lives on watch pages and reads the replay graph YouTube draws there.
- Host `https://roughcut-api.roughcut-aria.workers.dev/*` — the extension's own API, which runs the analysis.

**Remote code:** No. All code ships in the package; the API returns data only.

**Data collected** (tick these): Personally identifiable information (email address, only when you sign in to buy) · Website content (the URL of the video you ask to analyze).

**Certifications:** all three Limited Use statements apply and are true — see rough-cut.in/privacy.

**Privacy policy URL:** https://rough-cut.in/privacy
