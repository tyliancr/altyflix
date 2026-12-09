import * as esbuild from 'esbuild';

console.log('📦 Bundling Netlify Function api.mjs (self-contained)...');
await esbuild.build({
  entryPoints: ['netlify/functions-src/api.mjs'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = typeof __filename !== 'undefined' ? __createRequire(__filename) : __createRequire(import.meta.url);"
  },
  outfile: 'netlify/functions/api.mjs',
  minify: false,
  sourcemap: false
});
console.log('✅ Netlify Function api.mjs successfully bundled.');

