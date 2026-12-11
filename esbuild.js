const esbuild = require('esbuild');

const isWatch = process.argv.includes('--watch');
const isProduction = process.argv.includes('--production');

const buildOptions = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: !isProduction,
  minify: isProduction,
};

const builds = [buildOptions, {
  ...buildOptions,
  entryPoints: ['src/agyFiles.ts'],
  outfile: 'dist/agyFiles.js',
}, {
  ...buildOptions,
  entryPoints: ['src/cppoWait.ts'],
  outfile: 'dist/cppoWait.js',
}];

Promise.all(builds.map(options => isWatch
  ? esbuild.context(options).then(ctx => ctx.watch())
  : esbuild.build(options))).catch(() => process.exit(1));
