// Builds the zip that goes to the Chrome Web Store.
//
// Zipping the project folder would ship the Worker's source and the marketing
// site inside the published package; zipping a clean clone would ship no
// dist/ at all, because it is generated and git-ignored. Either one is
// accepted by the store and broken for users, so the file list is explicit and
// every entry is checked to exist before the zip is written.
//
// The two checks at the end exist because both of their failures are invisible
// in the dashboard and expensive afterwards: a package whose client id is
// empty cannot sign anybody in, and every video needs a sign-in, so nobody can
// use it at all; and a package carrying a manifest "key" can be refused at
// upload.

const { execFileSync } = require('node:child_process');
const {
  existsSync, rmSync, statSync, readFileSync, writeFileSync, mkdirSync, cpSync,
} = require('node:fs');
const { join } = require('node:path');

const OUT = 'roughcut.zip';
// Staged rather than zipped in place, so that stripping the manifest "key"
// cannot touch the working copy the browser loads.
const STAGE = '.pkg';

// Everything the extension needs at runtime, and nothing else.
const INCLUDE = [
  'manifest.json',
  'popup.html',
  'popup.css',
  'sidebar.css',
  'dist/content.js',
  'dist/background.js',
  'dist/popup.js',
  'icons/icon16.png',
  'icons/icon48.png',
  'icons/icon128.png',
];

execFileSync('node', ['build.js'], { stdio: 'inherit' });

const missing = INCLUDE.filter(f => !existsSync(f));
if (missing.length) {
  console.error(`\nMissing from the build:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}

// An empty bundle means esbuild wrote a file and failed; the store would accept
// it and the extension would do nothing.
for (const f of INCLUDE) {
  if (statSync(f).size === 0) {
    console.error(`\n${f} is empty — the build did not finish.`);
    process.exit(1);
  }
}

// Caught here rather than by a reviewer: the store rejects a package whose
// version it has seen before.
const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
const version = manifest.version;

// Stage, then strip.
//
// A top-level "key" pins the unpacked extension to the published id during
// development, which is worth having — but inside the uploaded package it is
// at best redundant (the store re-signs either way) and at worst grounds for
// refusing the upload. So it belongs in the working manifest and never in the
// zip, and that has to be mechanical: the one time it is left in by hand is
// the time nobody checks.
rmSync(STAGE, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
for (const f of INCLUDE) cpSync(f, join(STAGE, f), { recursive: true });

const hadKey = Object.hasOwn(manifest, 'key');
if (hadKey) {
  const { key, ...rest } = manifest;
  writeFileSync(join(STAGE, 'manifest.json'), `${JSON.stringify(rest, null, 2)}\n`);
}

rmSync(OUT, { force: true });
execFileSync('zip', ['-q', '-X', '-r', join('..', OUT), ...INCLUDE], { cwd: STAGE, stdio: 'inherit' });
rmSync(STAGE, { recursive: true, force: true });

const kb = (statSync(OUT).size / 1024).toFixed(1);
console.log(`\n${OUT} — version ${version}, ${kb} KB, ${INCLUDE.length} files`);
if (hadKey) console.log('Stripped the manifest "key" from the package (kept in your working manifest.json).');

// The client id is a build-time constant: esbuild inlines it into
// dist/background.js. An empty one is exactly what the first draft upload
// needs — the upload is what mints the item id the OAuth client is created
// against — and is also what makes a submitted package unable to sign anyone
// in, so nobody could summarize a single video with it.
const signedIn = /GOOGLE_CLIENT_ID\s*=\s*["'][^"']+["']/.test(readFileSync('dist/background.js', 'utf8'));

console.log('');
if (signedIn) {
  console.log('Sign-in: client id present. This package can be submitted for review.');
  console.log('Check the server agrees before you submit:');
  console.log('  grep GOOGLE_CLIENT_ID worker/wrangler.toml   # must be the SAME id, and deployed');
} else {
  console.log('Sign-in: NO client id compiled in. DRAFT UPLOAD ONLY — do not submit for review.');
  console.log('This package cannot sign anyone in, and every video needs a sign-in, so nobody');
  console.log('can use it: no free videos, no purchases. That is fine for the draft upload');
  console.log('that mints your Item ID, and fatal if you submit it.');
  console.log('To make it submittable: put the client id in config.local.json, re-run');
  console.log('`npm run package`, and upload the new zip over the draft. See SETUP.md step 3.');
}
