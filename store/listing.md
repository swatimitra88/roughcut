# Chrome Web Store listing — copy-paste source

Everything the dashboard's **Store listing** and **Privacy practices** tabs ask for.
Keep this file the single source so the listing and the product never drift.

## Store listing tab

**Name** (from manifest): Roughcut — AI Video Summaries

**Summary** (from manifest, 132 chars, exactly the limit): the `description` field in `manifest.json`.

**Category:** Productivity · **Language:** English

**Detailed description:**

```
Roughcut adds a panel beside the YouTube videos you watch. One click and you get:

• A summary: the key takeaways, then the full picture in plain prose.
• Chapters: the video split into sections you can click to jump straight to.
• Clips: the moments worth cutting into a short, ranked by how strong they are,
  with the segments viewers rewatch most marked.

Everything is read from the video itself by an AI model, so it works on videos
with no description, no chapters and no transcript. Roughcut listens as well as
watches, so a video with little talking gets a short summary. Roughcut reads
every minute of a video up to 3 hours long. For a longer video it reads the
first 3 hours, and the Summarize button says "first 3h" before you pay.

Works on regular YouTube videos, not Shorts or live streams. Summaries are always
in English, whatever language the video is in.

Your library lives in your browser, and each Google account has its own: signing
out hides it from the next person on that computer, and signing back in brings
it back. Every summary you've made is a click away in the popup: search it,
group videos into collections, save videos to summarize later, or combine
several summaries into one overview. Export anything as text or Markdown, or
keep your whole library as files in a folder on your computer.

Sign in with Google and get 5 free credits a month. A video costs 1 credit for
every 30 minutes of its length, and the price shows right under the Summarize
button before you start. Paid plans start at $5 a month for 20 credits, or buy
20 once for $6 with no subscription. Prices include tax. Your credits and plan
follow your Google account to any computer, and every video you've paid for
reopens free on any computer. Your library is kept on each computer.

Roughcut never downloads, stores or redistributes video. Your library is stored
only in Chrome. Signing in shares only your Google account ID and email address
with us. Read exactly what we collect at rough-cut.in/privacy.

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
- `storage`: keeps your library of summaries in your browser.
- `unlimitedStorage`: the library grows with every video; the default quota would silently stop saving.
- `scripting`: shows the panel in YouTube tabs that were already open when you installed, without a reload.
- `identity`: signs you in with Google before your first video. Free credits and plans belong to your Google account, so they work on any computer.
- Host `https://www.youtube.com/*`: the panel lives on watch pages and reads the replay graph YouTube draws there.
- Host `https://roughcut-api.roughcut-aria.workers.dev/*`: the extension's own API, which runs the analysis.

**Remote code:** No. All code ships in the package; the API returns data only.

**Data collected** (tick these): Personally identifiable information (the email address and Google account ID of every user, received at the Google sign-in everyone completes before their first video) · Website content (the ID of each YouTube video you ask to analyze, and the titles and summaries of videos you combine).

Leave **Location** unticked: the IP address is used only briefly by Cloudflare's rate limiter and is never stored, not even as a hash. That is true only once the Worker that dropped the per-network free cap is deployed and `migrations/0008_signin_free.sql` has run (SETUP.md, *Migration, once*).

**Certifications:** all three Limited Use statements apply and are true — see rough-cut.in/privacy.

**Privacy policy URL:** https://rough-cut.in/privacy

## Test instructions

Paste into the item's test instructions field, so the reviewer is not stopped by
the sign-in on the first video:

```
No test account is needed: any Google account works. Open any regular YouTube
video (not a Short) and the Roughcut panel appears beside it. Press Summarize. The first time, Roughcut
asks you to sign in with Google; it receives only your email address and Google
account ID. Each video produces its summary, chapters and clips together. Each
Google account gets 5 free credits a month, and a video costs 1 credit for every
30 minutes of its length. Summarize two videos under 30 minutes, then open the toolbar popup, select
both in the library and press Combine (one credit). That covers every feature.
No purchase is needed to test anything.
```
