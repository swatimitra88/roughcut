const esbuild = require('esbuild');
const fs = require('fs');
const watch = process.argv.includes('--watch');

// Account-specific values live in config.local.json, which is git-ignored so
// they never reach GitHub. Copy config.example.json to start one. Without it
// the build still works, but sign-in is off (see SETUP.md step 3).
let local = {};
if (fs.existsSync('config.local.json')) {
  local = JSON.parse(fs.readFileSync('config.local.json', 'utf8'));
} else if (!process.env.GOOGLE_CLIENT_ID) {
  console.warn('No config.local.json: building without a Google client id, so sign-in is off.');
}

// A value still holding the template's <placeholder> is treated as missing, so
// package.js's "client id present" check can't pass on an unedited copy.
// GOOGLE_CLIENT_ID in the environment wins (the local tests pass a dummy one).
// Watch mode reads this once: restart `npm run watch` after editing the file.
function clientId() {
  const id = process.env.GOOGLE_CLIENT_ID ?? local.googleClientId ?? '';
  if (id && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) {
    const from = process.env.GOOGLE_CLIENT_ID !== undefined ? 'GOOGLE_CLIENT_ID' : 'config.local.json googleClientId';
    console.warn(`${from} isn't a real client id ("${id}"), so sign-in is off.`);
    return '';
  }
  return id;
}

const shared = {
  bundle: true,
  format: 'esm',
  target: 'chrome127',
  outdir: 'dist',
  minify: false,
  define: { __GOOGLE_CLIENT_ID__: JSON.stringify(clientId()) },
};

const builds = [
  { ...shared, entryPoints: ['src/background.js', 'src/popup.js'] },
  // The content script runs as a classic script, and two copies can land in
  // one page's isolated world (install-time injection, or a fresh copy after
  // an update). Unwrapped, the second copy's top-level names would rebind the
  // live copy's; an IIFE keeps each copy's names to itself.
  { ...shared, format: 'iife', entryPoints: ['src/content.js'] },
];

if (watch) {
  Promise.all(builds.map(b => esbuild.context(b))).then(ctxs => {
    ctxs.forEach(ctx => ctx.watch());
    console.log('Watching for changes...');
  });
} else {
  Promise.all(builds.map(b => esbuild.build(b))).then(() => {
    console.log('Build complete → dist/');
  }).catch(() => process.exit(1));
}
