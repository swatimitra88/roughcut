# Launch setup

Everything here has to happen in this order. The order is not a preference —
each step produces a value the next one needs.

One exception: section 6, *Go live on payments*, comes **after** the store
approves the item and before you press Publish. Do sections 7 and 8 and
*Before you submit — verify* first, and submit while checkout is still in
Dodo's test mode.

**No video runs until steps 1 to 4 are done**, free or paid. Every video needs
a Google sign-in, and until then the extension has no Google client to sign in
against: the panel says sign-in isn't set up, and only saved summaries open.

---

## 1. Create the Chrome Web Store item (this is what fixes the extension ID)

Your server only accepts calls from the extension IDs it lists. An unpacked
copy's ID (`devExtensionId` in `config.local.json`) is a hash of this folder's
path on this Mac. **The Web Store assigns a different, permanent ID on publish.** If you
submit without doing this, every call from every installed copy returns 403 —
summaries, chapters, clips, and checkout. The listing would be live and
completely broken.

1. Build the package:
   ```bash
   npm run package
   ```
2. Go to the [Developer Dashboard](https://chrome.google.com/webstore/devconsole),
   **Add new item**, and upload `roughcut.zip`. **Do not submit for review.**
3. The permanent **Item ID** is now shown on the item page and in its URL.
   Copy it.
4. On the item's **Package** tab, choose **View public key**. Copy the long
   base64 block between the BEGIN/END lines, with the newlines removed.

### Pin the ID for local development

Add the public key to `manifest.json` as a top-level `"key"` so the unpacked
copy you develop against shares the published ID instead of silently drifting:

```json
"key": "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A..."
```

This does not change the published ID — the store re-signs the package either
way. It only keeps `chrome://extensions` showing the same ID as the dashboard.

The key reveals the store item's ID, so keep it off GitHub: run
`git update-index --skip-worktree manifest.json` once after adding it, and git
will leave your local change out of every commit.

---

## 2. Tell the server about the published ID

```bash
cd worker
```

`wrangler.toml` holds this account's IDs, so it is git-ignored and stays on
this Mac. On a fresh clone, copy `wrangler.example.toml` to `wrangler.toml`
and fill in the `<...>` values first. Older commits still contain a
`wrangler.toml` (with placeholders), so checking one out replaces your file and
switching back deletes it: keep a copy in `worker/backups/` (git-ignored) and
refresh it whenever you edit the file.

Edit `wrangler.toml` and list both IDs, comma-separated — the dev one keeps
working alongside the published one:

```toml
ALLOWED_EXTENSION_IDS = "<dev-extension-id>,<store-item-id>"
```

Then deploy, **before** submitting for review:

```bash
npx wrangler deploy
```

Deploying after approval instead of before leaves a window where live users get
403.

If this is the first deploy of the Worker that requires sign-in for every
video, run *Migration, once* (under Operations, at the end) right after it.

---

## 3. Create the Google OAuth client

The redirect URI contains the extension ID from step 1, which is why this
cannot be done first.

1. **Consent screen first.** Open
   [Google Auth Platform](https://console.cloud.google.com/auth/overview) and
   run the onboarding wizard: app name, user support email, audience
   **External**, contact email, agree, Create. Until this exists the console
   *replaces* the create-client form with a "Configure consent screen" prompt,
   so doing it the other way round dead-ends at the step everything else
   depends on. There is no API to enable — the old "turn on the Google+ API"
   advice has been dead since 2019.
2. On [Data Access](https://console.cloud.google.com/auth/scopes), add only
   `openid` and `.../auth/userinfo.email`. Nothing else, and this matters more
   than it looks — see step 6 below.
3. On [Clients](https://console.cloud.google.com/auth/clients) → **Create
   client** → application type **Web application**.
   - Not "Chrome Extension". That type exists only for a different API and has
     no redirect URI field at all, so it cannot work with this flow.
   - Leave **Use this client for an AI-powered agent** unchecked. It cannot be
     changed afterwards; ticking it means deleting the client and starting over.
4. Under **Authorized redirect URIs**, add exactly:
   ```
   https://<extension-id>.chromiumapp.org/google
   ```
   Byte-for-byte, and **with no trailing slash** — `getRedirectURL('google')`
   in [`src/lib/auth.js`](src/lib/auth.js) produces a URL ending in `/google`.
   Add a second URI for your unpacked dev id if you did not pin the key in
   step 1. Leave **Authorized JavaScript origins** empty.
5. Copy the **Client ID**. Copy the **Client secret** now too — Google shows
   it once and thereafter only its last four characters.
6. Set the publishing status to **In production**. On
   [Audience](https://console.cloud.google.com/auth/audience), choose
   **Publish app** and confirm. Every video now starts with a Google sign-in,
   so this consent screen is the first thing every new user sees.
   Google documents an exception for an app that requests only name, email and
   profile: in Testing, its users need not be listed as test users, see no
   warning, and keep their consent past 7 days. Do not rely on it. The
   exception is keyed to the *scopes*, not to the status, so one extra scope
   added later would bring back the 100-test-user cap, the warning screen and
   the 7-day expiry for every new user at once, looking exactly like your own
   session handling breaking. In production costs nothing here: `openid` and
   `email` are non-sensitive scopes, so Google asks for no app verification
   and shows no unverified-app warning. Step 2 still matters: a sensitive
   scope would send the app through Google's verification review.
7. **Verify the brand**, so the consent screen says Roughcut. Without brand
   verification Google shows only your domain there, not the app name or logo.
   - **Deploy the site first** (see *Publishing the site* in section 7, after
     the migration in *Migration, once*). The check reads the live homepage
     and privacy policy, and the policy must already say that every user signs
     in. So this step can wait until the rest of this guide is done, but it
     must be finished before you submit (section 8).
   - On [Branding](https://console.cloud.google.com/auth/branding), set the
     app name **Roughcut**, the user support email, the app homepage
     `https://rough-cut.in`, the privacy policy `https://rough-cut.in/privacy`
     and the terms of service `https://rough-cut.in/terms`. The support email
     dropdown lists only the Google account you are signed in with and Google
     Groups you manage.
   - Under **Authorized domains**, add `rough-cut.in`. Google also wants
     redirect URI domains authorized; the redirect host is
     `<extension-id>.chromiumapp.org`, which is Chrome's and cannot be verified
     by you. If the console asks for it, add the domain it names, and do not
     change the client type to get around it (see step 3). Only
     `rough-cut.in`, which hosts the homepage and policies, needs verifying.
   - Prove you own `rough-cut.in` in
     [Google Search Console](https://search.google.com/search-console), signed
     in with a Google account that is an owner or editor of this Cloud project.
   - Back on Branding, choose **Verify Branding**. It usually completes in a
     few minutes. When the status reads **Ready to publish**, choose
     **Publish branding** within 7 days, or the result lapses and you verify
     again.

Then put the client ID into `config.local.json` (copy
[`config.example.json`](config.example.json) to start it). `build.js` compiles
it into the extension. The file is git-ignored, so the ID stays off GitHub:

```json
"googleClientId": "<your-client-id>.apps.googleusercontent.com"
```

If `npm run watch` is running, restart it after editing the file.

And into `worker/wrangler.toml`, under `[vars]`, as the **same value**:

```toml
GOOGLE_CLIENT_ID = "<your-client-id>.apps.googleusercontent.com"
```

Both copies are needed, and they are needed for different reasons. The
extension's copy builds the Google URL a person is sent to. The Worker's copy
is sent in the token exchange and is what an id token's `aud` claim is checked
against — without it, a token minted for any other application would be
accepted. **Set only one and sign-in does not start at all.** Without the
Worker's copy, the Worker treats sign-in as not configured and every video and
every checkout comes back `SIGNIN_UNAVAILABLE`. Without the extension's copy,
the panel says sign-in isn't set up and never calls the Worker. Either way
nobody can use the product.

A client ID is public and belongs in both. A client secret belongs in neither
— that is why the token exchange happens on the Worker, against a value set in
step 4.

---

## 4. Set the two server secrets

Run these from `worker/`. Both prompt for the value, so nothing ends up in your
shell history:

```bash
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

Paste the client secret from step 3 at the prompt. A secret is set on the
deployed Worker immediately, but the `GOOGLE_CLIENT_ID` you put in
`wrangler.toml` is not — that one only takes effect on the next deploy:

```bash
npx wrangler deploy
```

The session secret signs the tokens the extension carries. Generate it and pipe
it straight in, so the value never appears on screen:

```bash
openssl rand -base64 48 | npx wrangler secret put SESSION_SECRET
```

Until the client ID and both secrets are in place, the Worker treats sign-in as
not configured and answers every video with `SIGNIN_UNAVAILABLE`, exactly as if
the client ID were missing.

**Never change `SESSION_SECRET` after launch.** Rotating it signs out every
user at once, free and paid, and nobody can run a video until they sign in
again. They can, but it is a bad day.

---

## 5. Turn off license keys in Dodo

Sign-in replaced them. Left on, Dodo keeps emailing buyers a key that nothing
accepts.

In the Dodo dashboard, set **license keys off** for all four products: Starter,
Standard, Pro and the credit pack. Then confirm:

```
https://roughcut-api.roughcut-aria.workers.dev/admin/dodo-check?k=<ADMIN_TOKEN>
```

`problems` should be empty. The check now flags license keys being **on**, so
re-enabling them later will not go unnoticed.

---

### Let subscribers upgrade

When a subscriber runs out, Roughcut offers the bigger plans as **Upgrade**.
The button opens the customer's Dodo account page, where they pick the new
plan and pay only for the days left in the month. The Worker needs no change:
it records whatever plan Dodo reports after the switch. In the Dodo dashboard,
in test mode (done 11 Nov 2026) and again in live mode:

1. **Settings → Subscriptions**:
   - **Allow Subscription Updates**: on.
   - **Allow Multiple Subscriptions**: off. The Worker keeps one plan per
     customer, so a second live plan would be billed but grant nothing.
   - **Default upgrade & downgrade behavior**:
     - Upgrade: starts **Immediately**, charged **Prorated, keep billing date**.
       This is the only mode Dodo documents as granting the bigger plan's
       extra credits for the time left.
     - Downgrade: starts **Next billing date**, charged **Do not bill**.
       "Difference immediately" would store the whole price gap as credit
       against later renewals.
     - If the payment fails: **Prevent plan change**. "Apply anyway" moves
       the customer up and then puts the whole subscription on hold.
2. **Products → Collections → Create Collection**: name `Roughcut plans`,
   brand RoughCut, products Starter, Standard and Pro (not the one-time pack),
   behaviour left on "Inherit from business". Plan changes only work between
   products in one collection.

Dodo's docs don't say how many credits a mid-month upgrade grants, so check
it in test mode: buy Starter with a test card, use some credits, press
Upgrade on Standard, change plan on the account page, then compare the
balance before and after.

## 6. Go live on payments

**When:** after the store approves the item, and before you press Publish
(LAUNCH-CHECKLIST, *Before real money*). While the review runs, checkout must
stay in test mode: the reviewer instructions in `store/listing.md` say
nothing is charged. So submit first, with *Publish automatically* unticked
(LAUNCH-CHECKLIST S17), and come back here once the item is approved.

The Worker still points at Dodo's **test** mode (`DODO_MODE = "test"`), so real cards
are never charged — that is this section's job to change. Dodo's own side is already done:

**Verification is complete** (confirmed 8 Nov 2026): Product Information, Personal
Information and Bank Verification all approved, and the dashboard reports live payments
active. Nothing in this section needs re-submitting. What remains below is purely your own
cutover from test resources to live ones — and **before** you make it, run the test-card
purchase in *Before you submit — verify* at the end of this guide. Test cards are refused
in live mode, so that check cannot be done afterwards.

Two notes kept from deciding the category, because they still bind after approval. Dodo's
welcomed list is three entries — "SaaS & AI products", "Digital goods", "Templates, Plugins
& Apps" — and Roughcut is the first; there is no consumer-vs-business axis. More importantly
the policy enforces an ongoing *match* between the approved submission and what actually
ships, so changing what the product does can put you out of alignment with an approval you
already hold. "Proxy, cloaking, or anti-terms tools" is the clause to watch: it stopped
applying the day the private YouTube endpoint came out of `src/lib/heatmap.js`, and would
apply again if it ever went back in.

1. In Dodo, create the four products and the credit entitlement in **live**
   mode (each product's ⋮ menu has **Copy to Live Mode**). Tick **Tax
   Inclusive Pricing** on all four, so buyers pay exactly the $5 / $10 / $20 /
   $6 the panel and site show. Repeat the subscription settings and the
   `Roughcut plans` collection from *Let subscribers upgrade* above. Then
   create a live webhook pointing at
   `https://roughcut-api.roughcut-aria.workers.dev/v1/dodo/webhook`
   — copy that path exactly. The Worker answers webhooks only at
   `/v1/dodo/webhook`; anything else 404s, and a 404 on a webhook means Dodo
   takes the money while the buyer gets no credits. Dodo retries 8 times over
   ~28 hours and then stops, so a wrong path is silent and permanent.

   **Tick these 27 events on it**, the same list as the test endpoint. The
   address alone is not enough: on 20 Dec 2026 the test endpoint had the
   right address but was not sent `payment.succeeded`, and the test purchase
   was taken by Dodo and reached no account.

   - payment: `payment.succeeded`, `payment.failed`, `payment.processing`,
     `payment.cancelled`
   - subscription: `subscription.active`, `subscription.renewed`,
     `subscription.updated`, `subscription.plan_changed`,
     `subscription.on_hold`, `subscription.past_due`, `subscription.failed`,
     `subscription.cancelled`, `subscription.expired`, `subscription.paused`,
     `subscription.unpaused`, `subscription.payment_method_inactive`,
     `subscription.update_payment_method`
   - refund: `refund.succeeded`, `refund.failed`
   - dispute: `dispute.opened`, `dispute.accepted`, `dispute.expired`,
     `dispute.lost`
   - credit: `credit.added`, `credit.expired`
   - other: `checkout_session.blocked`, `payout.success`

   The server acts on `payment.succeeded`, `payment.failed` and every
   `subscription.*` event; the setup check (step 4) treats a missing one of
   those as a problem and the rest as a note.
2. Update `worker/wrangler.toml` in one edit: `DODO_MODE = "live"`, plus the
   live `DODO_BUSINESS_ID`, `DODO_CREDIT_ID` and all four `DODO_PRODUCTS` IDs.
   Mixing a live mode with test IDs silently fails.
3. ```bash
   npx wrangler secret put DODO_API_KEY
   npx wrangler secret put DODO_WEBHOOK_SECRET
   npx wrangler deploy
   ```
4. Open the admin page, `https://roughcut-api.roughcut-aria.workers.dev/admin?k=<ADMIN_TOKEN>`.
   Under **Payments**, **Setup check (live mode)** must say *nothing to fix*.
   It reads the products, the credit type and the webhook endpoint from Dodo
   by content: the address, whether it is enabled, and which events it is
   sent. If it says Dodo would not list the webhooks, check those three by
   hand in Dodo → Developer → Webhooks and keep a screenshot.
5. Make one real Pack purchase from a Google account that is not yours (a
   friend's, or a second account of yours). Within a minute the panel must
   show the Pack's credits, and within a few minutes the admin page must show
   **Last webhook from Dodo** a few minutes ago at most and **Last purchase
   linked … (by webhook)**. *By backup check* still there after ten minutes
   means the webhook did not deliver: go back to step 1. In Dodo → Developer →
   Webhooks → the live endpoint → **Logs**, the purchase's messages must show
   200. A 409 *wrong business* there is the fault under *Dodo's webhook log
   shows 409 "wrong business"* (Operations).
6. Refund that purchase with *A customer asks for a refund* (Operations),
   steps 5 and 6. Dodo does not take the Pack's credits back by itself, so
   step 6 matters. Dodo pays refunds out of your Dodo balance, and a first
   live payment adds less than its price to it (tax and fees come off), so a
   full refund of this first $6 may be refused. If it is, refund part of it,
   or wait until other payments raise the balance (Payouts → Balances). Either
   way, refund within 30 days: after that Dodo's dashboard refuses.

---

## 7. Fill in the store listing's privacy fields

Every user now signs in before their first video, so the extension collects
an email address and a Google account ID from everyone, and the dashboard's
**Privacy practices** tab must say so. A mis-declared form is a rejection, not
a nit. `store/listing.md` has the exact text.

- **Privacy policy URL**: `https://rough-cut.in/privacy`
- Tick exactly the four data types `store/listing.md` lists, each with the
  reason written there: **Personally identifiable information** (the email
  address and Google account ID of every user), **Website content** (the ID,
  length and replay timings of each video sent for analysis, and the titles
  and summaries sent to Combine), **Web history** (which YouTube videos each
  account analyzed, and when) and **Financial and payment information** (the
  plan, credit balance and Dodo's customer and payment IDs; card details go
  to Dodo, never to Roughcut)
- Leave **Location** unticked. The IP address is used only by Cloudflare's
  rate limiter and is not stored, not even as a hash, once the new Worker is
  deployed and *Migration, once* has run.
- Write a one-line justification for each permission: `storage` (the library),
  `scripting` (show the panel in tabs already open at install),
  `unlimitedStorage` (the library grows), `identity` (sign in with Google
  before the first video)
- The form asks separately about the two **host permissions**:
  `https://www.youtube.com/*` (the panel lives on watch pages and reads the
  replay graph YouTube draws there) and
  `https://roughcut-api.roughcut-aria.workers.dev/*` (the extension's own API)
- **Single purpose**, one sentence: *Summarizes the YouTube video you are
  watching into key takeaways, clickable chapters and clip suggestions.*
- Certify the three Limited Use statements
- Fill in the **test instructions** with the block in `store/listing.md`.
  Reviewers now meet the sign-in on their first video, so tell them any
  Google account works and that no purchase is needed. The block names two
  short public videos. Before you submit, summarize both once on the live
  server from your own account, after the last server deploy (*Before you
  submit — verify*, step 6).

### Trader details and the contact email

EU law makes the Chrome Web Store ask every publisher whether they are a
**trader** (selling as a business) or a non-trader. Roughcut sells plans, so
expect to be a trader; Google says the choice is yours to make. A trader
gives a legal name, an address and a phone number. Google checks the phone
by SMS, and shows these details publicly at the bottom of the store listing.
An item that sells anything must show a physical address anyway.

1. **Decide first** what you are happy to publish, because it stays on the
   listing: a business or virtual-office address rather than your home, and
   a phone number you can keep for years and that receives SMS, for example
   a separate SIM. Changing the phone, the name or the country later means
   doing verification again.
2. Developer Dashboard → **Account**: declare **Trader** and complete the
   verification. It is free but needs a Google payments profile. Only the
   Google account that starts the verification can finish or edit it, so
   use the one you will keep.
3. **Contact email**: set it to `support@rough-cut.in`, but only once a test
   mail to that address has been seen arriving (LAUNCH-CHECKLIST S12). The
   store mails a verification link to it; click it.

**Passes when:** the Account page shows the trader details verified, and
they are the address and phone you chose (LAUNCH-CHECKLIST S15 and S12b).

### The Store listing tab, which is a separate rejection

The Submit button stays disabled until the listing has **at least one 1280×800
(or 640×400) screenshot**. A 440×280 small promo tile is optional but fills the
card in search results. Both now exist: five 1280×800 frames captured from the
real extension in `store/screenshots/` (`5-price.jpg` is the same frame as
`5-price.png`, saved smaller), and `store/promo-tile-440x280.png`. The
detailed description, single-purpose line and every permission justification are
in `store/listing.md`, ready to paste; the 132-character summary in
`manifest.json` (exactly the store's limit) is what the dashboard shows as the short one.

### Publishing the site

The pages at rough-cut.in deploy separately from the API, and the API deploy
never touches them:

```bash
cd site && npx wrangler deploy
```

Run that after any edit under `site/public/`. The privacy URL above, the
`/thanks` return page, and the three policy links inside the extension all point
at this deployment. Deploy it before brand verification (step 3.7) and before
you submit, because both Google's check and the store reviewer read the live
privacy page, and it must already say that every user signs in.

The privacy page dated 26 December 2026 says Roughcut uses Google's **paid**
Gemini service. Deploy it only after Gemini billing is on (LAUNCH-CHECKLIST
S11), or the page says something untrue. **Passes when:**
`https://rough-cut.in/privacy` shows *Last updated 26 December 2026*
(LAUNCH-CHECKLIST S11b).

---

## 8. Rebuild and re-upload before you submit

**This is the step most likely to cost you the launch.** `GOOGLE_CLIENT_ID` is
a build-time constant: esbuild inlines it, so the zip carries whatever
`config.local.json` held when it was built. The zip uploaded in step 1 was built
before the client existed, so it has an empty one — correct then, fatal now.

Submit that first zip and nobody can run a single video, free or paid: the
panel says sign-in isn't set up, and nothing reaches the Worker. Reviewers see
that too, so expect a rejection rather than a silent approval, and a lost
review cycle.

```bash
npm run package
```

It now prints which of the two you are holding. It must say *"client id
present. This package can be submitted for review."* Verify the artifact
rather than `dist/`, because only the artifact is what you upload:

```bash
unzip -p roughcut.zip dist/background.js | grep -c apps.googleusercontent.com
```

Non-zero. Then upload the new zip over the draft, and only then submit.

---

## Before you submit — verify

With the published ID allowlisted and the Worker deployed:

1. Load the unpacked extension, open a YouTube video and press Summarize.
   The panel asks you to sign in; a Google account chooser appears, and after
   it the summary runs and the panel shows 4 credits left (5 free a month, minus 1
   for a video up to 31 minutes, on an account that has not used any this month). No `FORBIDDEN_ORIGIN`.
2. Click a plan. Dodo's checkout opens without another sign-in, because you
   are already signed in.
3. Pay with the India test card `4576 2389 1277 1450`, `06/32`, `123`.
   Do this **before** step 6 switches `DODO_MODE` to `"live"` — test cards are
   refused in live mode, so once you have cut over, this check can no longer be
   run at all. Check the webhook endpoint registered in *test* mode is
   `/v1/dodo/webhook` too; an earlier draft of this guide gave the wrong path.
   **Passes when:** within a minute the panel shows the plan's credits without
   a reload, and within a few minutes the admin page shows *Setup check (test
   mode): nothing to fix*, *Last webhook from Dodo* a few minutes ago at most,
   and *Last purchase linked … (by webhook)*. A 200 in Dodo's delivery log is
   not enough on its own. A 409 *wrong business* there is the fault under
   *Dodo's webhook log shows 409 "wrong business"* (Operations).
4. Sign in on a **second browser profile** with the same Google account.
   Confirm the plan is there and that the free credits match the first
   profile: in the popup, hover the plan line. It should read "… paid · 4 of 5
   free this month", not 5 of 5 (the panel shows free and paid added together,
   for example 24 credits left after Starter). Free credits belong to the
   account, and this is the only way to know that works.
5. Sign in with a Google account that is **not** the project owner and is not
   listed anywhere in the Cloud console. It must go straight through. An
   "Access blocked" page or an unverified-app warning means the publishing
   status or the scopes are wrong (steps 3.2 and 3.6). The consent screen
   should say Roughcut; if it shows only the domain, brand verification
   (step 3.7) is not published yet.
6. After the last server deploy, summarize the two videos named in the test
   instructions in `store/listing.md`, once each, from your own account.
   This proves both work for the reviewer, and stores them in the shared
   cache, so the reviewer's summaries come back in seconds. **Passes when:**
   both summaries show. The first time, the credit count drops by 1 for
   each (both are under 31 minutes). If the panel says *Already yours · no
   credits needed* instead (you summarized it before), the count stays the
   same and the summary showing is the pass. A server deploy can empty the
   cache, so do it again after any later deploy. On that repeat, first
   delete both from your library (popup → the bin on each row → *Delete?*),
   or use the second browser profile from step 4. A summary your library
   shows by itself never asks the server, so it proves nothing.

---

## Operations once people are paying

**What a video costs.** The price is decided by the server from Gemini's free
`countTokens` call, which itemises audio at 32 tokens per second — the client's
duration is only a hint for the cost line. To see what the server will charge
for a video before anyone pays:

```bash
curl -s "https://roughcut-api.roughcut-aria.workers.dev/admin/count?k=$ADMIN_TOKEN&v=<VIDEO_ID>"
```

`durationSec` and `credits` in the reply are what a customer is charged. If
`byModality` ever stops listing `AUDIO`, pricing silently falls back to the
client's figure — treat that as an incident.

**Backup.** `links` is the only record of which Google account owns which Dodo
customer; lose it and every paying customer is locked out with their credits
intact at Dodo. From `worker/`:

```bash
npm run db:backup
```

writes `backups/roughcut-<date>.sql` (git-ignored, because it contains
customers' email addresses). Run it before every change you make to the
database yourself: each migration, each account deletion, and any
`wrangler d1 execute` that writes. The privacy page says we do. Run it also
after the first real purchases. Applied so far: 0007 and 0008 (sign-in),
0009 (claim charges, 13 Dec 2026). 0010 (payment health, below) is the next
one.

A backup is customer data, so:

- Keep backups only on this Mac, in `worker/backups/`. Never email, upload,
  share or commit one, and don't copy them into a cloud folder.
- On the 1st of each month, from `worker/`, make a fresh backup, then list
  the backups older than 50 days, then delete them:

  ```bash
  npm run db:backup
  find backups -name 'roughcut-*.sql' -mtime +50
  find backups -name 'roughcut-*.sql' -mtime +50 -delete
  ```

  The privacy page promises no backup is kept past 90 days. Why 50 and not
  90: this runs only once a month, so a backup that is 50 days old today is
  about 81 days old at the next clean-up. That leaves a week to spare if you
  run it late. The fresh backup first means one recent copy always stays.
  The first `find` shows what the second deletes. Deleted is gone, so check
  the list first. The copy of `wrangler.toml` in the same folder (section 2)
  holds no customer data; keep it.
- If you ever load a backup back into the database, every account deleted
  since that backup comes back. Run `scripts/delete-account.sh` again for
  each of them (the requests are in your support@ mail), or the privacy
  page's promise is broken.

**Migration, once.** Right after the first deploy of the Worker that requires
sign-in, and before you deploy the site, from `worker/`:

```bash
npm run db:backup && npm run db:migrate
```

That applies two files, both safe to run again:

- `migrations/0007_deleted_accounts.sql`, the table
  `scripts/delete-account.sh` writes and `identify()` reads. Without it the
  delete script fails on its first statement with `no such table`, and
  nothing is deleted.
- `migrations/0008_signin_free.sql`, which deletes what the old free model
  left in D1: free-video counts per install, network-address hashes, and
  unlocks owned by an install rather than an account. Run it after the deploy,
  not before: until the new Worker is live, the old one keeps writing those
  rows. The privacy policy says none of them are stored, so it must have run
  before that page goes live.

**Claim charges, once, before the deploy that needs them.** The Worker with
the 240-second read deadline records each read's charge on its claim, so
`maintenance()` refunds a read that died instead of deleting its claim. Apply
the columns first, from `worker/`:

```bash
npm run db:backup && npm run db:migrate-claims
```

`migrations/0009_claim_charges.sql` only adds columns, so the Worker running
today is unaffected. Without it the new Worker still refunds failures it sees,
but a read that dies mid-way keeps its credits spent, as before. A second run
stops at "duplicate column name" and changes nothing.

**Payment health, once, before the deploy that needs it.** The Worker that
checks the webhook settings and repairs missed purchases keeps its notes in
two new tables and one new column. From `worker/`:

```bash
npm run db:backup && npm run db:migrate-payments
```

then, as its own command, so it runs even if the step above was already done
once:

```bash
npx wrangler deploy
```

`migrations/0010_payment_health.sql` only adds (two tables, an index and a
column), so the Worker running today is unaffected. Deployed without it, payments work exactly as before, but the
backup check cannot run and the admin page says *Payment tracking is not set
up yet*. A second run stops at "duplicate column name" and changes nothing.

**Customer paid, still shows Free.** What normally happens: Dodo sends
`payment.succeeded` to the webhook and the account shows the credits within
seconds. If that message is missing, the server also asks Dodo directly, every
30 seconds while the buyer's panel or popup is open and from the 10-minute job
for 3 days, so most cases fix themselves within 10 minutes. When a customer
writes anyway:

1. Open the admin page. **Paid but not linked** lists every payment from the
   last 30 days that reached no account, with what the buyer typed at checkout
   and the Roughcut account that opened the checkout.
2. Press **Link** on their payment. It links only when the payment came
   through a checkout Roughcut opened for that account, the same check the
   webhook makes. A fully refunded or disputed payment is never listed or
   linked: the refund was the answer. A partly refunded one is listed, marked
   *partial refund*, and links as usual. Linking needs an admin password of at
   least 24 characters (LAUNCH-CHECKLIST S0).
3. If it says the checkout record is gone or the payment did not come through
   a Roughcut checkout, type the Google email the customer signs in to
   Roughcut with and press **Link** again. It links only when Dodo's customer
   has that same email; if the emails differ it asks for **Link anyway**. Press
   that only when the customer wrote from that Google address with the
   receipt for this payment. Changing the email starts the check again. If two
   Roughcut accounts have used that address it links nothing, because it
   cannot tell which is theirs: refund the payment in Dodo and ask the
   customer to buy again from Roughcut while signed in with the Google account
   they use now. If the row says *subscription* (Starter, Standard or Pro), also
   cancel that subscription in Dodo (Subscriptions → that subscription →
   Cancel), or it renews next month and the same thing happens again.
4. If it says the account already follows another Dodo customer, two first
   purchases went through side by side. The fix is a merge in Dodo, by their
   support: the payment's row (and its line under **Webhooks and purchases**)
   shows both customer ids; send them both. The row stays under **Paid but not
   linked** until Dodo has merged them (or the payment is refunded); then
   press **Dismiss** on its line under **Webhooks and purchases**. If both
   payments are subscriptions, the customer now pays for two: cancel one in
   Dodo (Subscriptions → Cancel) whether or not they merge, and refund it if
   the customer asks.
5. Reply to the customer: their credits show the next time they open the
   popup or panel.

Then look at **Webhooks and purchases** on the same page. *Found by the backup
check* that is still there ten minutes after the purchase, or an old *Last
webhook*, means the webhook itself is broken: run the setup check and read
Dodo → Developer → Webhooks → Logs. (The backup check can beat a working
webhook by a few seconds; the webhook then changes the line to *by webhook*.)
Press **Dismiss** on any *could not be linked* line once it is dealt with,
including test purchases after the switch to live. A 401 in Dodo's webhook log means
the signing secret on the server is not that endpoint's: copy the endpoint's
Signing secret from Dodo and run `npx wrangler secret put DODO_WEBHOOK_SECRET`
again. A 409 *wrong business* is a different fault: see *Dodo's webhook log
shows 409 "wrong business"* below.

**A customer asks for a refund.** What rough-cut.in/refunds promises, and so
what you do:

- A **first payment**, asked about within **7 days** of paying, with
  **fewer than 5 credits** of it used: refund it in full, no questions.
- A **renewal**: not refunded. Cancel the plan at the next billing date
  instead, so they are not charged again. Their credits stay usable until
  then.
- **Charged by mistake, charged twice, or a failure on our side**: put it
  right, whatever the date: a refund, or the credits back.
- If the law where they live gives them more (a longer or unconditional
  right to cancel), that wins.

The server does nothing when a payment is refunded or disputed, and Dodo
does not take the credits back by itself (its docs say so for credit packs;
check the balance for plans too). So removing the credits, step 6, is yours.
There is no Roughcut tool for any of this yet; everything below is in the
Dodo dashboard, mostly on one page: **Sales → Customers**, search the email,
open the customer.

1. **Find the payment.** Search **Sales → Customers** for the email they
   wrote from (the refund page asks them to write from the address they paid
   with) and open the customer. **Transactions History** lists their
   payments, with the date, the amount, and *one-time* (the Pack) or
   *subscription* (Starter, Standard or Pro). If no customer has that email,
   they paid with another address. Ask for the payment ID on their receipt
   email (it starts `pay_`), or find it from the Google email they sign in to
   Roughcut with, from `worker/`:

   ```bash
   npx wrangler d1 execute roughcut --remote --command "SELECT p.payment_id FROM purchases p JOIN accounts a ON a.uid = p.uid WHERE a.email = '<their Google email>'"
   ```

   It only reads. Then open
   `https://roughcut-api.roughcut-aria.workers.dev/admin/dodo-lookup?id=<pay_…>&k=<ADMIN_TOKEN>`.
   It shows that payment as Dodo holds it; the `email` under `customer` is
   the address to search for.
2. **Check what the policy allows** (the list above): is it their first
   payment, and within 7 days? Dodo's own limit is 30 days from the payment.
   After that its dashboard refuses, and only Dodo's support can refund:
   email them from the address your Dodo account is registered with, and
   give the payment ID. Their address is on Dodo's *Refunds* help page.
3. **See how much of that purchase was used.** On the customer's page, open
   the **Credits** tab. Not **Wallets**: that one is money. **Recent
   Transactions** lists the credits the purchase added, every use since, and
   the running balance. For a first payment the sum is simple: what the
   purchase gave (20 for the Pack or Starter, 50 for Standard, 120 for Pro)
   minus the **Available Balance** now is what they used. Roughcut spends the
   5 free monthly credits first, and those never appear in Dodo, so they
   never count. A failed video's credits come back by themselves and show as
   a plus line, so they don't count either.
4. **Cancel the plan, if it is a subscription.** The Pack is one-time: skip
   this step. On the customer's page, **Active Subscriptions** → click the
   plan → cancel it.
   - Refunding a first payment in full: cancel **immediately**, so it can
     never renew.
   - Not refunding (a renewal), or they only want to stop: cancel **at the
     next billing date**. The plan runs to the end of the month they paid
     for, then stops, and their credits stay usable until then.

   Customers can also cancel themselves: Plans → **Manage plan** in
   Roughcut's popup, or the link in their receipt email.
5. **Refund.** In **Transactions History**, press **Initiate Refund** on the
   payment. Choose **Full refund**, or **Partial refund** with the amount to
   give back. Type a reason of at least 5 characters (for example "First
   payment, refund policy") and confirm. Dodo emails the customer a receipt,
   and the money goes back to the card or account they paid with, usually
   within 3 to 15 business days. Wait until the refund shows *succeeded*. If
   Dodo refuses it:
   - *Balance too low*: Dodo pays refunds out of your Dodo balance (Payouts
     → Balances), not out of the payment, and keeps its fees. Wait for more
     payments to come in, or, if it can't wait, email Dodo support with the
     payment ID.
   - *More than 30 days*: email Dodo support.
   - *A refund is already in progress* on this payment: wait for it to finish.
6. **Remove that purchase's unused credits.** Back on the **Credits** tab,
   look at the **Available Balance**. If it still holds the refunded
   purchase's credits, press **Apply Credit/Debit** → **Debit**. The amount
   is what the purchase gave minus what step 3 found used, and never more
   than the balance. Reason: "Refund of pay_…". Remove only that purchase's
   credits: credits from any other purchase stay. After a small *partial*
   refund, for goodwill, usually remove nothing. **Passes when:** the balance
   dropped by exactly that amount, and within a minute the customer's popup
   shows the new figure. Videos they already summarized stay theirs and still
   reopen free. If the payment is listed under *could not be linked* on the
   admin page, press **Dismiss** on it.
7. **Reply to the customer.** For a refund:

   ```
   Hi <name>,

   I've refunded your Roughcut payment of <amount>. It goes back to the
   card or account you paid with, usually within 3 to 15 business days,
   depending on your bank. Dodo Payments, who handle our billing, has
   emailed you the receipt. <I've also cancelled your <plan> plan, so you
   won't be charged again.> Your 5 free credits a month are still there if
   you want them.

   Sorry Roughcut wasn't right for you, and thanks for trying it.

   Roughcut support
   ```

   For a renewal you are not refunding:

   ```
   Hi <name>,

   Renewals aren't refunded (rough-cut.in/refunds), but I've cancelled your
   <plan> plan, so you won't be charged again. Your credits stay usable
   until <date>.

   Roughcut support
   ```

**A customer disputes a payment (a chargeback).** Dodo emails you, and the
dispute appears in Dodo → **Transactions → Disputes**, tab **Needs
response**. Dodo takes the disputed amount and a dispute fee out of your
balance as soon as it opens. You have **10 days**, until the **Respond by**
date; no answer means the customer wins. The server does nothing on a
dispute either.

1. Open the dispute and read the reason.
2. If the customer is right (a charge they didn't make, or a refund we
   owed): press **Accept dispute**. That returns their money. Don't refund as
   well: a refund on a disputed payment fails anyway.
3. If they used what they paid for: press **Counter dispute** and send
   everything at once, because evidence can be sent only once (up to 10
   files of 5 MB each). Send the receipt; the customer's **Credits** tab
   showing their uses after the payment, with dates; your emails with them;
   and rough-cut.in/refunds and rough-cut.in/terms. A saved draft with at
   least one file is sent by Dodo itself in the last 3 hours before the
   deadline.
4. Either way, do steps 4 and 6 of the refund runbook: cancel the
   subscription if it is still active (Dodo may have cancelled it already),
   and remove that purchase's unused credits. If you win, give them back with
   **Apply Credit/Debit** → **Credit**.

**Dodo's webhook log shows 409 "wrong business".** The server refuses a
webhook that is signed with its secret but comes from a different Dodo
business or mode: a test endpoint's secret on a live server, or the other way
round. It answers 409 *wrong business*. Dodo shows each of those deliveries
as failed and retries it for about a day (8 tries over about 28 hours), and
the admin page warns under **Webhooks and purchases**. Nothing in those
messages is applied: purchases reach accounts only if the backup check finds
them, and plan changes and cancellations are missed. To fix it:

1. Check `DODO_MODE` in `worker/wrangler.toml`: that is the mode the server
   should be in.
2. Make `DODO_BUSINESS_ID` in `worker/wrangler.toml` and the webhook signing
   secret belong to that same mode. For the secret, open that mode's
   endpoint in Dodo → Developer → Webhooks, copy its **Signing secret**, and
   run `npx wrangler secret put DODO_WEBHOOK_SECRET`. For the business ID,
   compare it with the one Dodo shows in that mode.
3. `npx wrangler deploy`
4. In Dodo → Developer → Webhooks → the endpoint → **More actions** →
   **Recover failed messages**, pick a starting point from before the first
   409 (for example *3 days ago*) and press **Recover**. It also works after
   Dodo has stopped retrying, as far back as two weeks.

**Passes when:** the endpoint's **Logs** show 200 for the recovered messages
and for new ones, and the admin page's warning has gone.

**Admin page warnings.** Two warnings under **Service** point at a problem
outside Dodo:

- **Calls from an extension ID the server does not allow.** A copy of
  Roughcut with an extension ID that is not in `ALLOWED_EXTENSION_IDS`
  called the server and was refused. The line names only the last refused
  ID. Compare it with the store item's ID (Developer Dashboard → the item;
  it is also in the store address).
  - It is the store ID and that ID is not in `ALLOWED_EXTENSION_IDS` yet:
    every store user is being refused. Add it to `ALLOWED_EXTENSION_IDS` in
    `worker/wrangler.toml`, keeping the dev ID, and deploy (section 2).
  - It is the store ID and you have already added it and deployed: the line
    turns grey and says *That ID is now in ALLOWED_EXTENSION_IDS … this is
    fixed*. If it stays red, the ID in `wrangler.toml` differs from the
    store's: check it letter by letter and deploy again.
  - Any other ID is someone's own unpacked copy (the code is public, and
    each unpacked copy gets its own ID). Ignore it; the server already
    refuses it. That red line goes away 30 days after its last refused call.
- **Gemini is refusing videos for billing or limits.** Google refused the
  server's AI calls: billing is off, a payment failed, prepaid credit ran
  out, a rate or spend limit was reached, or the API key was refused. The
  warning quotes what Gemini said. Meanwhile each new video fails without
  being charged: the panel says *No response. Try again. No credits used.*,
  and the credits go back (a paid give-back Dodo doesn't take at once is
  retried by the 10-minute job). A failed Combine is given back too. A video
  already in the shared cache still works and is charged as usual. Check
  Google AI Studio → **Billing** (billing account active, payment fine,
  prepaid credit left), then AI Studio → **Rate limits** (a limit at 100%,
  or the spend limit per 10 minutes for your tier). When it is fixed,
  summarize one short video you have never summarized. It should take a
  minute or so; a summary back within seconds came from the shared cache and
  did not ask Gemini, so try another video. Once a new video has been read,
  the line turns grey and says *so it looks fixed*. If it stays red after
  your test video worked, reload the admin page.

**Deleting an account.** The privacy policy promises deletion within 30 days of
a request to support@. From `worker/`, back up first (see *Backup*):

```bash
npm run db:backup && scripts/delete-account.sh <google-uid>
```

It prints the Dodo customer id first — Dodo holds the buyer's name and payment
records as merchant of record, so the request must go to them too — then
removes every row and tombstones a hash of the uid so a still-valid session
token cannot recreate the account. A fresh Google sign-in lifts the tombstone
(it blocks old tokens, not the person), and tombstones expire after 60 days.
The rows include the account's free-video count, so someone who signs in again
in the same month starts with 5 free credits. Copies of the account in
database backups go when the monthly clean-up deletes those backups, before
they are 90 days old as long as you never skip a month (see *Backup*).

**Spend ceiling.** `DAILY_CALL_CAP` in `wrangler.toml` is the most free Gemini
calls the Worker will make in a day, and therefore the most the free tier can
cost: roughly $0.06 a video, so 300 is about $18 a day worst case. Raise it as
paying customers justify it, and keep a Google Cloud budget alert on the Gemini
project as the backstop.

Free credits are limited per Google account, and nothing limits how many
accounts one person holds (the per-network cap is gone), so this cap is the
only bound on total free spend. Someone with many accounts can use up the
day's free budget for everyone. That shows up as free users being refused
with `DAILY_LIMIT` (the reply carries `resetsAt`, the next midnight UTC, and
`pool`) rather than as a bill; paid calls draw on `DAILY_PAID_CAP` and are not
affected.

