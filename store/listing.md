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
it back. Your summaries are a click away in the popup: search them, group
videos into collections, save videos to summarize later, or combine several
summaries into one overview. The library holds 500 summaries; past that, the
oldest ones not filed in a collection make room for new ones. Export anything
as text or Markdown, or keep your whole library as files in a folder on your
computer.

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

**Data collected** (tick these four, and nothing else):
- **Personally identifiable information:** the email address and Google account ID of every user, received at the Google sign-in everyone completes before their first video.
- **Financial and payment information:** for buyers, the plan, its status and renewal date, the credit balance, and Dodo Payments' customer ID and payment IDs. Card and billing details go to Dodo only; we never see them.
- **Web history:** the server keeps which YouTube videos each account analyzed, and when, so a video already paid for reopens free.
- **Website content:** the ID, length and public replay timings of each YouTube video you ask to analyze, and the titles and summaries of the videos you combine.

Leave **Location** unticked: the IP address is used only briefly by Cloudflare's rate limiter and is never stored, not even as a hash. That is true only once the Worker that dropped the per-network free cap is deployed and `migrations/0008_signin_free.sql` has run (SETUP.md, *Migration, once*).

**Certifications:** all three Limited Use statements apply and are true — see rough-cut.in/privacy.
They depend on Gemini's paid service: on the free tier Google may use what we
send to improve its products. Turn on billing in AI Studio before you submit.

**Privacy policy URL:** https://rough-cut.in/privacy

## Test instructions

Paste into the item's test instructions field, so the reviewer is not stopped by
the sign-in on the first video. Before you paste, open both links and check they
still play. Checkout must still be in Dodo's test mode while the review runs; if
you switch to live first, change the "Plans" paragraph.

```
No test account is needed: any Google account works.

1. Open https://www.youtube.com/watch?v=MMmOLN5zBLY (TED-Ed, "The benefits
   of a bilingual brain", 5 min). The Roughcut panel appears beside the video.
2. Press Summarize. The first time, a Google window asks you to sign in.
   Roughcut receives only the account's email address and Google account ID.
   The summary then starts by itself and can take a minute or two. The
   Summary, Chapters and Clips tabs fill in together.
3. Do the same on https://www.youtube.com/watch?v=2W85Dwxx218 (TED-Ed, "Why
   do we dream?", 6 min).
4. Click the Roughcut icon in the Chrome toolbar (in the puzzle-piece menu if
   it is not pinned). Both videos are in the library. Tick the box beside each
   one, then press Combine 2. One overview of both videos opens.

Credits: each Google account gets 5 free credits a month. A video costs
1 credit for every 30 minutes of its length, and Combine costs 1, so this
test uses 3. Summarizing the same video again costs nothing. If you need
more credits for the review, write to support@rough-cut.in.

Collections: in the popup, click a summary to open it, press + New, type a
name and press Enter, then click the new collection's name to file the
summary in it. The collection bar above the library list appears once the
library holds 10 videos, or as soon as one collection exists.

Plans: the plan buttons (popup > gear icon > Plans) open a Dodo Payments
checkout page. During review, checkout runs in Dodo's test mode, so nothing
is charged. No purchase is needed to review any feature.

Support: support@rough-cut.in
```
