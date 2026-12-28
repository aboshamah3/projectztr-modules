import { readFile } from 'node:fs/promises';
import { defineConfig } from 'tsup';

// pdfkit loads its built-in fonts with a runtime `createRequire(...)('#standard-fonts/<name>')`, which
// a bundler cannot follow (the bundle then fails at the first page). Turn those calls into plain
// `require('pdfkit/standard-fonts/<name>')` so the font data is bundled with the tool.
const pdfkitFonts = {
  name: 'pdfkit-standard-fonts',
  setup(build: { onLoad(o: { filter: RegExp }, cb: (a: { path: string }) => Promise<{ contents: string; loader: 'js' }>): void }) {
    build.onLoad({ filter: /pdfkit[\\/]js[\\/]pdfkit\.node\.mjs$/ }, async (a) => ({
      contents: (await readFile(a.path, 'utf8')).replace(/require\$1\('#standard-fonts\/(\w+)'\)/g, "require('pdfkit/standard-fonts/$1')"),
      loader: 'js',
    }));
  },
};

// One self-contained ESM file: installed tools live outside the repo, so every dependency
// (sdk, zod, ...) is bundled. CJS dependencies get a real `require` for Node built-ins.
export default defineConfig({
  entry: { index: 'src/index.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  esbuildPlugins: [pdfkitFonts],
  bundle: true,
  noExternal: [/.*/],
  loader: { '.md': 'text' },
  splitting: false,
  sourcemap: false,
  dts: false,
  metafile: true, // registry/build.mjs reads from it which packages of others are in the bundle
  banner: { js: "import { createRequire as __ztrCreateRequire } from 'node:module'; const require = __ztrCreateRequire(import.meta.url);" },
});
