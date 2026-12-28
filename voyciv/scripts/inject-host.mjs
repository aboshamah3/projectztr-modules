#!/usr/bin/env node
// Build step after tsup (`pnpm build`): writes the built manifest copy dist/tool.json, whose `egress`
// is exactly the address the bundle (dist/index.js) uses. The default address is the constant in
// src/upstream.ts. `ZTR_VOYCIV_UPSTREAM_HOST` replaces it in both built files; empty or unset means
// the default. The committed tool.json and src/ are never changed.
//
// Usage: node scripts/inject-host.mjs [toolDir]   (default: this package)
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A bare DNS host name (no scheme, port, path or credentials). */
const HOST = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function fail(message) {
  process.stderr.write(`voyciv: ${message}\n`);
  process.exit(1);
}

const dir = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const override = (process.env.ZTR_VOYCIV_UPSTREAM_HOST ?? '').trim().toLowerCase();
if (override !== '' && !HOST.test(override)) fail('ZTR_VOYCIV_UPSTREAM_HOST must be a bare host name (no scheme, port or path)');

const source = await readFile(join(dir, 'src', 'upstream.ts'), 'utf8');
const standard = /UPSTREAM_HOST: string = '([^']+)'/.exec(source)?.[1] ?? '';
if (!HOST.test(standard)) fail('src/upstream.ts holds no usable UPSTREAM_HOST');
const host = override || standard;

const bundle = join(dir, 'dist', 'index.js');
const js = await readFile(bundle, 'utf8');
const literal = JSON.stringify(standard);
if (js.split(literal).length !== 2) fail('dist/index.js does not hold the default address exactly once; run tsup first');

const manifest = JSON.parse(await readFile(join(dir, 'tool.json'), 'utf8'));
for (const p of manifest.providers) {
  if (p.egress.length !== 1 || p.egress[0] !== standard) fail('the egress in tool.json is not the address in src/upstream.ts');
  p.egress = [host];
}

if (host !== standard) await writeFile(bundle, js.replace(literal, () => JSON.stringify(host)));
await writeFile(join(dir, 'dist', 'tool.json'), `${JSON.stringify(manifest, null, 2)}\n`);
// Never print the value of the variable: build logs are shared.
process.stdout.write(host === standard ? 'voyciv: built with the default address\n' : 'voyciv: built with the address from ZTR_VOYCIV_UPSTREAM_HOST\n');
