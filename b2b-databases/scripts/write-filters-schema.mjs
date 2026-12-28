// Writes dist/filters.schema.json (the file tool.json's `filtersSchemaRef` names) from the built
// tool, so the filters schema is generated from the count action's input and never edited by hand.
// Run by `pnpm build` after tsup. Usage: node scripts/write-filters-schema.mjs [toolDir]
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = resolve(process.argv[2] ?? join(fileURLToPath(new URL('.', import.meta.url)), '..'));
const mod = await import(pathToFileURL(join(dir, 'dist', 'index.js')).href);
const file = join(dir, mod.FILTERS_SCHEMA_FILE);
await writeFile(file, `${JSON.stringify(mod.filtersJsonSchema(), null, 2)}\n`);
process.stdout.write(`wrote ${mod.FILTERS_SCHEMA_FILE}\n`);
