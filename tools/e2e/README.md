# End-to-end rehearsal

Drives the real unpacked extension in Chrome for Testing against the production
API and screenshots every user-facing state. This is the regression net: run it
before a release and look at `out/`.

```bash
npm install                      # puppeteer-core is a devDependency
npx @puppeteer/browsers install chrome@stable --path tools/e2e/browsers
node tools/e2e/flows.js          # ~5 min, spends the profile's 3 free credits once
node tools/e2e/recapture.js      # paywall + restored-from-library states, free
node tools/e2e/seektest.js       # jump-to accuracy on a playable video, free
```

`profile/` persists between runs so the same install id (and its three free
credits) is reused; delete it to start as a brand-new user. Branded Google
Chrome ignores `--load-extension` since 137, hence Chrome for Testing. The
unpacked id is derived from the repo path, so run from the same checkout the
Worker's `ALLOWED_EXTENSION_IDS` names.
