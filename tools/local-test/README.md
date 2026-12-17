# Local browser tests

Tests the extension's own behaviour (panel, popup, library, sign-in) in the
Chrome already installed on this Mac, headless, against `fake-server.js`, a
stand-in for the Roughcut server. Nothing reaches Google sign-in, Gemini or
Dodo, so a run costs nothing (owner-flow.js does open real YouTube pages).
Each run rebuilds `dist/` with a stand-in sign-in ID: run `npm run build`
afterwards before loading the folder in Chrome or running `tools/e2e/`.

```bash
node tools/local-test/owner-flow.js     # accounts, sign-out, expired sign-in (opens real YouTube)
node tools/local-test/popup-simple.js   # the library as a plain list
node tools/local-test/journeys.js       # the journeys the UX review changed
```

Run them one after another, never two at once.

`journeys.js` never loads YouTube: each watch page is a stand-in the test
serves, with a player whose length and ad it sets, and Chrome resolves no host
but localhost. It checks the price before any charge (during an ad, after
sign-in, when the server measures more), the daily-limit and
video-unavailable messages, Copy and Download, the selection bar, Combine's
saved overviews, a batch that runs with the popup closed, and a checkout still
open. The folder export is checked first, in Node, with a stand-in folder.

- Each run builds the extension, copies it to `out/` pointed at the fake
  server, and starts Chrome with a fresh throwaway profile under `out/`. Your
  own Chrome profile is never used.
- Branded Chrome ignores `--load-extension` since version 137, so the
  extension is loaded with puppeteer's `installExtension` instead.
- One browser at a time: the Mac ran out of memory with several.
- Screenshots land in `out/shots/`.

`kit.js` holds the helpers (launch, sign in through a stubbed Google window,
open a video, read the panel's state). The fake server's `/test/*` routes set
who signs in next, how long a summary takes, which session to refuse, a
video's measured length (its price), a refusal such as `DAILY_LIMIT` or
`VIDEO_UNAVAILABLE`, an account's credits and a checkout still open; see the
top of `fake-server.js`.
