# Local browser tests

Tests the extension's own behaviour (panel, popup, library, sign-in) in the
Chrome already installed on this Mac, headless, against `fake-server.js`, a
stand-in for the Roughcut server. Nothing reaches Google, Gemini or Dodo, so a
run costs nothing.

```bash
node tools/local-test/owner-flow.js
```

- Each run builds the extension, copies it to `out/` pointed at the fake
  server, and starts Chrome with a fresh throwaway profile under `out/`. Your
  own Chrome profile is never used.
- Branded Chrome ignores `--load-extension` since version 137, so the
  extension is loaded with puppeteer's `installExtension` instead.
- One browser at a time: the Mac ran out of memory with several.
- Screenshots land in `out/shots/`.

`kit.js` holds the helpers (launch, sign in through a stubbed Google window,
open a video, read the panel's state). The fake server's `/test/*` routes set
who signs in next, how long a summary takes, and which session to refuse.
