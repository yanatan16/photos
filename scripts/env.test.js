import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENV = join(ROOT, 'scripts/env.js');
const S3_CLIENT = join(ROOT, 'scripts/s3client.js');

// Read rather than run: most commands start work on the live site at once.
const importsOf = (file) => [...readFileSync(file, 'utf8').matchAll(/(?:^import|\bfrom)\s+['"](\.[^'"]+\.js)['"]/gm)]
  .map(([, path]) => resolve(dirname(file), path));

const reach = (file, found = new Set()) => {
  if (found.has(file)) return found;
  found.add(file);
  for (const next of importsOf(file)) reach(next, found);
  return found;
};

const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const commands = Object.values(scripts)
  .map(line => line.match(/^node (scripts\/\S+\.js)/)?.[1])
  .filter(Boolean)
  .map(path => join(ROOT, path));
const DEMO = join(ROOT, 'scripts/admin/demo.js');

test('every command that can reach AWS loads .env', () => {
  // `npm run dev` reaches AWS through the Vite config.
  const live = [...commands, join(ROOT, 'vite.config.js')]
    .filter(file => file !== DEMO && reach(file).has(S3_CLIENT));

  assert.ok(live.length >= 10, `found only ${live.length}`);
  for (const file of live) assert.ok(reach(file).has(ENV), `${file} does not load .env`);
});

test('nothing the demo or its page is built from loads .env', () => {
  for (const file of [DEMO, join(ROOT, 'admin/vite.config.js')]) {
    const files = [...reach(file)];
    assert.ok(!files.includes(ENV), `${file} loads .env`);
    for (const each of files) assert.doesNotMatch(readFileSync(each, 'utf8'), /dotenv/, each);
  }
});
