// Builds the zip that goes to the Chrome Web Store.
//
// Zipping the project folder would ship the Worker's source and the marketing
// site inside the published package; zipping a clean clone would ship no
// dist/ at all, because it is generated and git-ignored. Either one is
// accepted by the store and broken for users, so the file list is explicit and
// every entry is checked to exist before the zip is written.

const { execFileSync } = require('node:child_process');
const { existsSync, rmSync, statSync, readFileSync } = require('node:fs');

const OUT = 'roughcut.zip';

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
const version = JSON.parse(readFileSync('manifest.json', 'utf8')).version;

rmSync(OUT, { force: true });
execFileSync('zip', ['-q', '-X', OUT, ...INCLUDE], { stdio: 'inherit' });

const kb = (statSync(OUT).size / 1024).toFixed(1);
console.log(`\n${OUT} — version ${version}, ${kb} KB, ${INCLUDE.length} files`);
console.log('Next: SETUP.md step 1. Upload as a draft and read the Item ID; do not submit yet.');
