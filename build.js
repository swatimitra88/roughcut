const esbuild = require('esbuild');
const watch = process.argv.includes('--watch');

const shared = {
  bundle: true,
  format: 'esm',
  target: 'chrome127',
  outdir: 'dist',
  minify: false,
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
