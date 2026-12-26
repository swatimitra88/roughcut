# Roughcut

**A Chrome extension that summarizes YouTube videos, splits them into chapters, and finds the moments worth clipping.**

Website: [rough-cut.in](https://rough-cut.in) · Support: support@rough-cut.in

> **Not in the Chrome Web Store yet.** It's built, tested and waiting to launch, so it can't be installed from the website today. The screenshots in [`store/screenshots/`](store/screenshots) show it working. To try it before launch, ask the owner.

![Roughcut's panel beside a YouTube video](store/screenshots/1-summary.png)

---

## What it does

Roughcut adds a panel beside the YouTube video you're watching. One click gives you:

- **Summary**: the key takeaways first, then the full picture in plain prose.
- **Chapters**: the video split into sections. Click a chapter to jump to it.
- **Clips**: the moments worth cutting into a short, ranked by strength, with the parts viewers rewatch most marked.

The AI reads the video itself (pictures and sound), so it works on videos with no description, no chapters and no transcript. Summaries are always in English, whatever language the video is in.

It works on public YouTube videos up to 3 hours long. For a longer video it reads the first 3 hours and says so before you pay. It can't read Shorts, live streams, or private or members-only videos.

Every summary you make is saved to your **library**, which opens from Roughcut's icon in Chrome's toolbar. In the library you can search, group videos into collections, save videos to summarize later, combine several summaries into one overview, and export as text or Markdown. Each Google account has its own library. The library stays on the computer where you made it, and keeps about 500 summaries: past that, the oldest ones not in a collection are removed. A video you paid for can always be reopened free from the server.

## Pricing (payments are still in test mode)

| Plan | Price | Credits |
|---|---|---|
| Free, with Google sign-in | $0 | 5 a month |
| Starter | $5 a month | 20 a month |
| Standard | $10 a month | 50 a month |
| Pro | $20 a month | 120 a month |
| Credit pack | $6, one time, no subscription | 20, use within 12 months |

- A video costs **1 credit for every 30 minutes** of its length, with one minute's grace, up to 6 credits for 3 hours. For example, a 31-minute video is 1 credit and a 45-minute one is 2.
- Combining 2 to 12 saved summaries into one overview costs 1 credit.
- The price shows under the Summarize button before anything is charged.
- A video your Google account has paid for reopens free, on any computer.
- Unused monthly credits don't carry over to the next month.
- Prices include tax. Payments go through [Dodo Payments](https://dodopayments.com).

## How it works

Roughcut has three parts, all in this repository:

```
 YouTube page                     Roughcut server                     Google Gemini (AI)
 ┌──────────────────┐  video id   ┌─────────────────────────┐ YouTube  ┌──────────────┐
 │ Chrome extension │ ──────────▶ │ Cloudflare Worker       │ ───────▶ │ watches and  │
 │ panel + popup    │ ◀────────── │ sign-in, prices, credits│ ◀─────── │ summarizes   │
 └──────────────────┘   summary   └───────────┬─────────────┘   link   └──────────────┘
                                              │ checkouts, payment notices,
                                              │ spending credits on each video
                                              ▼
                                        Dodo Payments

 Website rough-cut.in: the landing page, terms, refunds and privacy policy
```

1. **The extension** (`src/`, `manifest.json`, `popup.html`, `sidebar.css`). It runs in the person's Chrome. It shows the panel on YouTube, keeps each Google account's library in that browser, and talks only to the Roughcut server. Signing in opens Google's own sign-in page.
2. **The server** (`worker/`). It's a Cloudflare Worker, a small program that runs on Cloudflare's servers. It holds the AI key, so users never need their own. It does four jobs:
   - checks the Google sign-in;
   - measures each video's length to set the price;
   - counts credits;
   - keeps finished summaries for 90 days, so the AI doesn't have to read the same video again.

   Each account still pays its own credits for a video. Only reopening a video your own account paid for is free.
3. **The website** (`site/`), a plain static site on Cloudflare at rough-cut.in.

**Where data is kept**
- **D1 (Cloudflare's database):** accounts (each one's email address), the Dodo customer each account is linked to with its plan and renewal date, hashed records of deleted accounts, monthly free credits, which videos each account has paid for, checkouts and purchases, and a cached copy of each paying account's balance.
- **KV (Cloudflare's simple storage):** the finished summaries, plus short-lived markers the server uses while it works.
- **Dodo Payments:** paid credit balances. Dodo's figure is the real one: the server spends credits from Dodo on each video.

**No video data is sent.** The extension never downloads or stores video. For a summary it sends only the video's ID, its length and YouTube's "most replayed" markers. The server turns the ID into a YouTube link, and Gemini reads the video from YouTube directly. Combine is the one exception: it sends the titles and summaries of the videos you picked, for that one request.

## What's in this repository

| Folder or file | What it is |
|---|---|
| `src/` | Extension code. `content.js` is the panel on YouTube. `popup.js` is the toolbar popup and library. `background.js` runs in the background. `src/lib/` holds shared pieces: sign-in, server calls, library, collections, export. |
| `manifest.json`, `popup.html`, `popup.css`, `sidebar.css`, `icons/` | The extension's manifest, popup page, styles and icons |
| `build.js` | Bundles `src/` into `dist/` with esbuild (a JavaScript bundler) |
| `config.example.json`, `worker/wrangler.example.toml` | Templates for the two settings files that hold account IDs. The real ones (`config.local.json`, `worker/wrangler.toml`) are kept out of GitHub. |
| `package.js` | Builds `roughcut.zip` for the Chrome Web Store, with only the files the extension needs |
| `worker/` | The server: `src/index.js` (main API), `src/auth.js` (Google sign-in), `src/dodo.js` (payments and credits), `src/dashboard.js` (admin stats page), `schema.sql` and `migrations/` (database tables) |
| `site/` | The website (`public/`) and its Cloudflare settings |
| `store/` | The Chrome Web Store listing text, screenshots and promo tile |
| `tools/local-test/` | Automated browser tests against a stand-in server. Free: nothing reaches Google sign-in, the AI or payments. `owner-flow.js` does open real YouTube pages. ([README](tools/local-test/README.md)) |
| `tools/e2e/` | End-to-end run against the real server, with screenshots of every screen. Uses real credits and needs a signed-in Google account. ([README](tools/e2e/README.md)) |
| `tools/worker-test/` | Runs the real server code in Node against a stand-in Dodo and an in-memory database: how a purchase reaches its account (webhook, backup check, admin Link), what the setup check says about the webhook, and the admin page's warnings for Gemini refusals and unknown extension IDs. Needs Node 22.13 or later. |
| `SETUP.md` | How to set everything up: store item, Google sign-in, server secrets, payments, store privacy fields |
| `LAUNCH-CHECKLIST.md` | What must be true before submitting and before real money, each with a pass/fail test and the proof to keep |

## Running it yourself

These steps are for the owner and people the owner has given permission to. The code is not licensed for other use (see [LICENSE](LICENSE)).

You need Node.js and Google Chrome. The tests and the packaging step assume a Mac. On another system, set `CHROME` to your Chrome path and install `zip`.

**Settings that stay off GitHub**

Account-specific IDs (Google sign-in, Dodo products, Cloudflare database, extension IDs) are not in this repository. They live in two git-ignored files that you create from the templates:

- `config.local.json`, copied from `config.example.json`: the Google sign-in client ID that gets built into the extension. Without it the extension builds, but sign-in is off. Restart `npm run watch` after changing it.
- `worker/wrangler.toml`, copied from `worker/wrangler.example.toml`: the server's settings. Deploys read this file.

**Build the extension**

```bash
npm install
npm run build
```

To load it, open `chrome://extensions` in Chrome and switch on **Developer mode**. Click **Load unpacked**, which loads an extension from a folder instead of the store. Choose the cloned folder, the one with `manifest.json` in it. `npm run watch` rebuilds on every change.

**Why your copy may be refused**

A copy you load yourself gets its own extension ID, based on the folder it's in. The live server refuses IDs it doesn't know, and Google sign-in fails for them too. There are two ways to fix it:
- Ask the owner for the store item's public key and add it to `manifest.json` as `"key"` ([SETUP.md](SETUP.md), "Pin the ID for local development"). Your copy then gets the published ID. Don't commit that change: SETUP.md shows how to keep it out of git.
- Or the owner adds your ID to the server and to Google's sign-in settings (SETUP.md steps 2 and 3).

**Run the tests** (headless Chrome against a stand-in server; no real sign-in, AI or payment)

The tests rebuild `dist/` with a stand-in sign-in ID. Run `npm run build` again afterwards before loading the folder in Chrome.

```bash
node tools/local-test/journeys.js
node tools/local-test/owner-flow.js
node tools/local-test/popup-simple.js
node tools/worker-test/payments.mjs
```

Run them one at a time.

**Run the server on your own machine**

This needs your own Cloudflare, Google, Gemini and Dodo accounts.

1. Copy `worker/wrangler.example.toml` to `worker/wrangler.toml`, fill in the `<...>` values, and set `GOOGLE_CLIENT_ID` to your Google sign-in client ID (the same value as in `config.local.json`). Put each secret named in its comments into `worker/.dev.vars`, one `NAME=value` per line. `.dev.vars` is git-ignored too. Never commit it, and never put keys anywhere else in the repository.
2. Create the local database:

   ```bash
   cd worker
   npm install
   npm run db:local
   for f in migrations/*.sql; do npx wrangler d1 execute roughcut --local --file="$f"; done
   ```
3. Start the server:

   ```bash
   npx wrangler dev
   ```
4. The extension always calls the live server. To use your local one, change `API_BASE` in `src/lib/api.js` and the server address in `host_permissions` in `manifest.json`.

`npx wrangler secret put` changes the **live** server's secrets, not your local ones. Only the owner should use it, when setting up or rotating production.

**Build the store package**

```bash
npm run package
```

This builds the extension and writes `roughcut.zip`, ready to upload to the Chrome Web Store dashboard.

## Status

**Done**
- Store item created and package uploaded.
- Google sign-in set up.
- Server and website live.
- Payments set up in test mode.

**Still to do before launch**
- Make a test purchase in test mode and check the credits arrive.
- Fill in the store's privacy section and reviewer notes.
- Move Google sign-in from testing to production.
- Submit for review, with payments still in test mode (the reviewer notes say nothing is charged) and automatic publishing off.
- Once the store approves: switch payments to live mode, point the website's "Add to Chrome" button at the store page, then publish.

Details for each are in [SETUP.md](SETUP.md); [LAUNCH-CHECKLIST.md](LAUNCH-CHECKLIST.md) says what passing looks like.

---

Copyright © 2026 Swati Mitra. All rights reserved. The source is here to read; see [LICENSE](LICENSE). Not affiliated with YouTube or Google.
