import { defineConfig } from 'tsup';

// One self-contained ESM file (installed tools live outside the repo). Prompts ship as
// `prompts/*.md` in the package and are bundled as text, so the code and its prompts match.
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  bundle: true,
  noExternal: [/.*/],
  splitting: false,
  sourcemap: false,
  dts: false,
  metafile: true, // registry/build.mjs reads from it which packages of others are in the bundle
  loader: { '.md': 'text' },
  banner: { js: "import { createRequire as __ztrCreateRequire } from 'node:module'; const require = __ztrCreateRequire(import.meta.url);" },
});
