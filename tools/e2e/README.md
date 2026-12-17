# End-to-end rehearsal

Drives the real unpacked extension in Chrome for Testing against the production
API and screenshots every user-facing state. This is the regression net: run it
before a release and look at `out/`.

```bash
npm install                      # puppeteer-core is a devDependency
npx @puppeteer/browsers install chrome@stable --path tools/e2e/browsers
npm run build                    # always: the local tests leave a stand-in sign-in ID in dist/
node tools/e2e/flows.js          # ~5 min, spends some of the signed-in account's 5 free credits
node tools/e2e/recapture.js      # paywall + restored-from-library states, free
node tools/e2e/seektest.js       # jump-to accuracy on a playable video, free
```

Every video needs a Google sign-in, so the runs need `googleClientId` and
`devExtensionId` in `config.local.json` (SETUP.md step 3) and a profile that is
already signed in. Google may refuse to sign in a browser that automation is driving, so
sign in by hand once: from the repo root, start Chrome for Testing yourself
(the binary under `tools/e2e/browsers/`) with
`--user-data-dir=tools/e2e/profile --load-extension="$PWD"`, open any video,
press Summarize and finish the Google sign-in. `profile/` persists between runs,
so that session (60 days) is reused.

The five free credits belong to the Google account, not to the profile.
Deleting `profile/` signs you out; it does not give you fresh credits. To start
as a brand-new user, sign in with a different Google account of your own.

Branded Google Chrome ignores `--load-extension` since 137, hence Chrome for
Testing. The unpacked id is derived from the repo path, so run from the same
checkout the Worker's `ALLOWED_EXTENSION_IDS` names, and whose redirect URI is
registered on the OAuth client (SETUP.md step 3.4).
