const esbuild = require('esbuild');
const watch = process.argv.includes('--watch');

const shared = {
  bundle: true,
  format: 'esm',
  target: 'chrome127',
  outdir: 'dist',
  minify: false,
};

const entryPoints = [
  'src/background.js',
  'src/content.js',
  'src/popup.js',
];

if (watch) {
  esbuild.context({ ...shared, entryPoints }).then(ctx => {
    ctx.watch();
    console.log('Watching for changes...');
  });
} else {
  esbuild.build({ ...shared, entryPoints }).then(() => {
    console.log('Build complete → dist/');
  }).catch(() => process.exit(1));
}
