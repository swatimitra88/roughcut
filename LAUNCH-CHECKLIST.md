# Launch checklist

One line per thing that must be true before Roughcut goes out, and again
before real money. Each line says where to look, what counts as a pass, and
what to keep as proof. A line passes only when you have looked at the value
itself: "the webhook exists" is not a pass, "the webhook is sent
payment.succeeded" is. Write the date in the last column when it passes, and
do the whole "Before real money" part again right after the switch to live.

How-to for each step is in [SETUP.md](SETUP.md); this file only says what to
check and what passing looks like.

The admin page is `https://roughcut-api.roughcut-aria.workers.dev/admin?k=<ADMIN_TOKEN>`.
Treat that address like a password: its Link button moves a customer's
credits. Crop the address bar out of every proof screenshot.

## Before you submit to the Chrome Web Store

| # | Check | Where | Passes when | Proof to keep | Who | Date |
|---|---|---|---|---|---|---|
| S0 | Admin password is strong | Terminal, in `worker/`: `openssl rand -hex 24` prints a new password (letters and digits only, safe in a web address). Save it in your password manager, then run `npx wrangler secret put ADMIN_TOKEN` and paste it | Set once from that command; the old admin address stops working and the new one opens the page | Nothing (never screenshot it) | You | |
| S1 | Server is the current version | Terminal: `npx wrangler deploy` in `worker/` after the last change there | The deploy prints a version id, and the admin page shows a **Payments** section | The version id | You | |
| S1b | Cloudflare plan | Cloudflare → Workers & Pages → Plans | Workers Paid ($5 a month). The Free plan's limits (subrequests per run, database reads per day) can stop long videos and the 10-minute job | Screenshot | You | |
| S1c | Database backup | Terminal, in `worker/`: `npm run db:backup`, before S2's database step (SETUP, Operations → *Backup*) | A new `backups/roughcut-<date>.sql` exists on this Mac only (never shared, uploaded or committed), and no database backup in that folder is older than 50 days (the monthly clean-up in SETUP keeps every backup under the privacy page's 90 days) | The file name | You | |
| S2 | Database steps applied | Admin page, Payments | No line says *Payment tracking is not set up yet* (0010 applied; 0007–0009 already are) | Screenshot | You | |
| S3 | Payment setup, test mode | Admin page → Payments → Setup check | *Setup check (test mode): nothing to fix* | Screenshot | You | |
| S4 | Webhook events, test mode | Dodo (test) → Developer → Webhooks → the endpoint | Address ends in `/v1/dodo/webhook`, enabled, 27 events ticked (list in SETUP section 6) | Screenshot of the event list | You | 20 Dec 2026 (ticked) |
| S5 | A test purchase reaches the account | Panel + admin page | Within a minute the panel shows the plan's credits without a reload; within a few minutes admin shows *Last purchase linked … (by webhook)* | Popup screenshot + admin screenshot | You | |
| S6 | The reviewer's two videos work on the live server | YouTube: the two videos named in the test instructions in `store/listing.md`, once each, from your own account, after the last server deploy (S1) | Both summaries show. The first time, the count drops by 1 for each; if the panel says *Already yours · no credits needed* instead, the count stays the same and the summary showing is the pass. On a repeat (SETUP *Before you submit — verify*, step 6), delete both from your library first, or use a second browser profile: a summary your library shows by itself never asks the server, so it proves nothing. This also stores both in the shared cache, so the reviewer's summaries come back in seconds | Screenshot of each | You | |
| S7 | Sign-in works for someone who isn't you | A Google account not listed in the Cloud console | No "Access blocked", no unverified-app warning; consent screen says Roughcut | Screenshot | You | |
| S8 | Google sign-in is in production | Google Auth Platform → Audience | Publishing status *In production* | Screenshot | You | |
| S9 | Brand verified | Google Auth Platform → Branding | Verified and published (needs rough-cut.in in Search Console first) | Screenshot | You | |
| S10 | Sign-in under the store's extension ID | The store version, loaded locally with the store key | Sign-in, one summary and one checkout open work. Then, on the admin page under **Service**, no red *Calls from an extension ID the server does not allow* line names the store item's ID. A grey line saying that ID *is now in ALLOWED_EXTENSION_IDS* is a pass, and so is a red line naming some other ID (someone's own copy) | Screenshot | You + Claude | |
| S11 | Gemini billing | AI Studio → Billing | Billing on; tier and monthly ceiling written here; budget alerts at 50% and 90%. Must pass before S11b: the new privacy page says Roughcut uses Google's paid Gemini service | Screenshot | You | |
| S11b | The site carries the new privacy page | Terminal: `cd site && npx wrangler deploy`, only after S11 passes | `https://rough-cut.in/privacy` shows *Last updated 26 December 2026* | Screenshot | You | |
| S12 | Support inbox receives mail | Send a mail to support@rough-cut.in from another account | It arrives where you read mail | Screenshot | You | |
| S12b | Store contact email | Developer Dashboard → Account → contact email (SETUP section 7, *Trader details and the contact email*) | `support@rough-cut.in`, verified with the link the store mails to it. Only after S12 passes | Screenshot | You | |
| S13 | Store privacy form matches the privacy page | Developer Dashboard → Privacy practices | Ticks match `store/listing.md`: exactly Personally identifiable information, Website content, Web history, and Financial and payment information. Location unticked | Screenshot | You | |
| S14 | Reviewer instructions | Developer Dashboard → test instructions | Text matches `store/listing.md`; the two videos it names still play and were summarized in S6 | Screenshot | You | |
| S15 | Trader details | Developer Dashboard → Account (SETUP section 7, *Trader details and the contact email*) | Declared as a trader and verified (the phone took the SMS code); the address and phone shown are the ones you chose to publish, such as a business or virtual-office address and a separate number | Screenshot | You decide | |
| S16 | Zip is the latest build | `roughcut.zip` in the repo folder | Built after the last change to the extension; `npm run package` says the sign-in client id is present | The package output line | You + Claude | |
| S17 | Automatic publishing is off | Submit dialog | *Publish automatically* unticked (or Defer publish) | Screenshot | You | |

## Before real money (right after the switch to live)

Do these in order, on the day you switch, and keep the store item unpublished
until all of them pass.

| # | Check | Where | Passes when | Proof to keep | Who | Date |
|---|---|---|---|---|---|---|
| L1 | Live products | Dodo (live) → Products | All four exist, tax-inclusive, no discount, license keys off, credits as in test | Screenshot | You | |
| L2 | Dodo settings | Dodo (live) → Settings and Subscriptions | Same as test: credit rollover off, Auto Top-Up off, the plan-change and customer-portal settings from SETUP *Let subscribers upgrade*, and the `Roughcut plans` collection | Screenshots | You | |
| L3 | Server points at live | `worker/wrangler.toml` | `DODO_MODE = "live"` and every Dodo id is a live one, changed in one edit | Nothing to keep (ids stay off GitHub) | You | |
| L4 | Live secrets | Terminal | `npx wrangler secret put DODO_API_KEY` and `DODO_WEBHOOK_SECRET` done with the **live** values, then deployed | The deploy's version id | You | |
| L5 | Live webhook endpoint | Dodo (live) → Developer → Webhooks | One endpoint at `…/v1/dodo/webhook`, enabled, the same 27 events; any messages in its **Logs** show 200, not 409 *wrong business* | Screenshot of the event list | You | |
| L6 | Payment setup, live mode | Admin page → Payments → Setup check | *Setup check (live mode): nothing to fix*, and **Webhooks and purchases** has no warning about webhooks for another Dodo business | Screenshot | You | |
| L7 | A real purchase reaches the account | Buy the Pack with a real card on a second Google account | Within a minute the panel shows the Pack's credits; within a few minutes admin shows *Last webhook* minutes ago at most and *Last purchase linked … (by webhook)*; Dodo's webhook **Logs** show 200 for the purchase, not 409 *wrong business* | Screenshots + the receipt email | You | |
| L8 | The real purchase runs a video | Same account | One summary runs and the count drops | Screenshot | You | |
| L9 | Refund works | The L7 Pack, refunded with SETUP.md → Operations → *A customer asks for a refund*, steps 5 and 6 | The refund shows *succeeded*; the Pack's unused credits are removed with **Apply Credit/Debit** → **Debit**, and within a minute the popup shows the new balance. Write here whether Dodo removed any credits by itself. If Dodo says your balance is too low (a first payment adds less than $6 after tax and fees), refund part of it | Screenshot + a note here | You | |
| L10 | Nothing stuck | Admin page → Payments | *Paid but not linked: none*; no *could not be linked* lines left (press **Dismiss** on test-mode ones and on any dealt with; a two-customer payment leaves only after Dodo merges them; a refunded subscription payment needs its subscription cancelled in Dodo too) | Screenshot | You | |
| L11 | Site sends people to the store | rough-cut.in | *Add to Chrome* opens the Roughcut item page | Screenshot | You + Claude | |
| L12 | Publish | Developer Dashboard | Only now: press Publish | — | You | |

## If something fails

- **S5 or L7 fails** (credits don't show): open the admin page. *Found by the
  backup check* still there ten minutes after the purchase means the webhook
  did not deliver, so read Dodo → Developer → Webhooks → Logs. *Paid but not linked* lists the payment with a **Link**
  button. SETUP.md → *Customer paid, still shows Free* has the steps.
- **S3, S6 or L6 lists problems**: each line says what to change and where.
  Fix it, reload the admin page, and check again.
- **Dodo's webhook log shows 409 *wrong business*** (S5, L5 to L7): the
  server and the webhook belong to different Dodo modes. SETUP.md →
  Operations → *Dodo's webhook log shows 409 "wrong business"*.
- **The admin page warns, under Service, about calls from an extension ID
  the server does not allow** (S10), **or that Gemini is refusing videos for
  billing or limits** (S6, S11): SETUP.md → Operations → *Admin page
  warnings*.
- **A customer asks for a refund or disputes a payment**, and L9: SETUP.md →
  Operations → *A customer asks for a refund*, and the dispute entry after it.
- **The store rejects the item**: read the reason in the email, fix only that,
  rebuild the zip, re-upload and resubmit with automatic publishing still off.
