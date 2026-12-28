import { defineConfig } from 'tsup';

// One self-contained ESM file: installed tools live outside the repo, so every dependency
// (sdk, zod, ...) is bundled. CJS dependencies get a real `require` for Node built-ins.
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
  banner: { js: "import { createRequire as __ztrCreateRequire } from 'node:module'; const require = __ztrCreateRequire(import.meta.url);" },
});
