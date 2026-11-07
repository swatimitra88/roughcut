# Launch setup

Everything here has to happen in this order. The order is not a preference —
each step produces a value the next one needs.

The free tier works today without any of it. **Paying does not work until steps
1–4 are done**, because the extension has no Google client to sign in against.

---

## 1. Create the Chrome Web Store item (this is what fixes the extension ID)

Your server only accepts calls from one extension ID. Right now that is
`<dev-extension-id>`, which is a hash of this folder's path on
this Mac. **The Web Store assigns a different, permanent ID on publish.** If you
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

---

## 2. Tell the server about the published ID

```bash
cd worker
```

Edit `wrangler.toml` and list both IDs, comma-separated — the dev one keeps
working alongside the published one:

```toml
ALLOWED_EXTENSION_IDS = "<dev-extension-id>,<published-id>"
```

Then deploy, **before** submitting for review:

```bash
npx wrangler deploy
```

Deploying after approval instead of before leaves a window where live users get
403.

---

## 3. Create the Google OAuth client

The redirect URI contains the extension ID from step 1, which is why this
cannot be done first.

1. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials),
   create credentials → **OAuth client ID** → application type
   **Web application**.
   - Not "Chrome Extension". That type exists only for a different API and has
     no redirect URI field at all, so it cannot work with this flow.
2. Under **Authorized redirect URIs**, add exactly:
   ```
   https://<extension-id>.chromiumapp.org/google
   ```
   The match is byte-for-byte, including the trailing path. Leave **Authorized
   JavaScript origins** empty.
3. On the consent screen, add only the scopes `openid` and `email`. These are
   non-sensitive, so the app does not need Google's verification review and is
   not subject to the 100-user cap.
4. Copy the **Client ID**. Keep the **Client secret** on screen for step 4.

Then put the client ID into [`src/lib/auth.js`](src/lib/auth.js):

```js
export const GOOGLE_CLIENT_ID = '<your-client-id>.apps.googleusercontent.com';
```

And into `worker/wrangler.toml`, under `[vars]`, as the **same value**:

```toml
GOOGLE_CLIENT_ID = "<your-client-id>.apps.googleusercontent.com"
```

Both copies are needed, and they are needed for different reasons. The
extension's copy builds the Google URL a person is sent to. The Worker's copy
is sent in the token exchange and is what an id token's `aud` claim is checked
against — without it, a token minted for any other application would be
accepted. **Set only one and sign-in does not start at all**: the Worker treats
a missing client ID as "sign-in not configured" and every checkout comes back
`SIGNIN_UNAVAILABLE`.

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

**Never change `SESSION_SECRET` after launch.** Rotating it signs out every
customer at once; they can sign back in, but it is a bad day.

---

## 5. Turn off license keys in Dodo

Sign-in replaced them. Left on, Dodo keeps emailing buyers a key that nothing
accepts.

In the Dodo dashboard, set **license keys off** for all four products: Starter,
Standard, Pro and the video pack. Then confirm:

```
https://roughcut-api.roughcut-aria.workers.dev/admin/dodo-check?k=<ADMIN_TOKEN>
```

`problems` should be empty. The check now flags license keys being **on**, so
re-enabling them later will not go unnoticed.

---

## 6. Go live on payments

Still `test` today, so real cards are never charged.

1. In Dodo, create the four products and the credit entitlement in **live**
   mode, and create a live webhook pointing at
   `https://roughcut-api.roughcut-aria.workers.dev/v1/dodo/webhook`
   — copy that path exactly. The Worker answers webhooks only at
   `/v1/dodo/webhook`; anything else 404s, and a 404 on a webhook means Dodo
   takes the money while the buyer gets no credits. Dodo retries 8 times over
   ~28 hours and then stops, so a wrong path is silent and permanent.
2. Update `worker/wrangler.toml` in one edit: `DODO_MODE = "live"`, plus the
   live `DODO_BUSINESS_ID`, `DODO_CREDIT_ID` and all four `DODO_PRODUCTS` IDs.
   Mixing a live mode with test IDs silently fails.
3. ```bash
   npx wrangler secret put DODO_API_KEY
   npx wrangler secret put DODO_WEBHOOK_SECRET
   npx wrangler deploy
   ```

---

## 7. Fill in the store listing's privacy fields

The extension now collects an email address, so the dashboard's **Privacy
practices** tab must say so. A mis-declared form is a rejection, not a nit.

- **Privacy policy URL**: `https://rough-cut.in/privacy`
- Declare collection of **personally identifiable information** (email address)
  and **website content** (the YouTube URL sent for analysis)
- Write a one-line justification for each permission: `storage` (the library),
  `scripting` (show the panel in tabs already open at install),
  `unlimitedStorage` (the library grows), `identity` (sign in to buy)
- Certify the three Limited Use statements

---

## Before you submit — verify

With the published ID allowlisted and the Worker deployed:

1. Load the unpacked extension, open a YouTube video, run one summary.
   No `FORBIDDEN_ORIGIN`.
2. Click a plan. A Google account chooser appears, then Dodo's checkout.
3. Pay with the India test card `4576 2389 1277 1450`, `06/32`, `123`.
4. Sign in on a **second browser profile** and confirm the plan is there.
   That is the whole point of this change, and the only way to know it works.
