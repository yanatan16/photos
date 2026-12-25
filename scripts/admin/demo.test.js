import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Readable } from 'stream';
import { setTimeout as delay } from 'timers/promises';
import { fileURLToPath, pathToFileURL } from 'url';
import sharp from 'sharp';
import { createDemo } from './demo.js';
import { createCloudFrontClient, createS3Client } from '../s3client.js';
import { tempDir } from '../testing/tempDir.js';

const DEMO = fileURLToPath(new URL('./demo.js', import.meta.url));
const WATCH = fileURLToPath(new URL('../testing/watchAws.js', import.meta.url));

// ── as a program ──────────────────────────────────────────────────────────────

// Everything the demo must not pick up: settings in the folder it is started from.
const POISON = [
  'POISONED=yes', 'AWS_PROFILE=poisoned', 'AWS_ACCOUNT_ID=111111111111', 'PHOTOS_BUCKET=poisoned',
  'PHOTOS_PUBLIC_URL=https://poisoned.invalid', 'DISTRIBUTION_ID=poisoned', 'VITE_POISONED=yes',
].join('\n');

// Runs a script in a folder with a poisoned .env, noting which AWS clients it
// made and which settings it ended with.
const runWatched = (t, script, args = []) => {
  const parent = tempDir(t);
  const cwd = join(parent, 'cwd');
  const temp = join(parent, 'temp');
  const report = join(parent, 'report.json');
  mkdirSync(cwd);
  mkdirSync(temp);
  writeFileSync(join(cwd, '.env'), POISON);

  const child = spawn(process.execPath, ['--import', pathToFileURL(WATCH).href, script, ...args], {
    cwd,
    // Nothing from this Mac's own settings, and no way to its AWS sign-in.
    env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: temp, WATCH_REPORT: report },
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });

  return {
    child,
    temp,
    exited: new Promise(resolve => { child.on('exit', resolve); }),
    output: () => output,
    report: () => JSON.parse(readFileSync(report, 'utf8')),
  };
};

const until = async (check, what) => {
  for (let tries = 0; tries < 1200; tries += 1) {
    const found = await check();
    if (found) return found;
    await delay(25);
  }
  throw new Error(`Gave up waiting for ${what()}`);
};

test('the demo starts with no AWS settings', async (t) => {
  const demo = runWatched(t, DEMO, ['--port', '0']);
  const [address] = await until(
    () => demo.output().match(/http:\/\/127\.0\.0\.1:\d+/),
    () => `an address in: ${demo.output()}`,
  );

  const page = await (await fetch(address)).text();
  assert.match(page, /<html[^>]* data-app="photos-admin"/);
  assert.match(page, /<title>Photos admin<\/title>/);
  // The deploy looks for this in the public site's script, so it has to be in
  // the admin's script too, and not only in its page.
  const [, src] = page.match(/<script[^>]*\ssrc="([^"]+)"/);
  assert.match(await (await fetch(new URL(src, address))).text(), /photos-admin/);
  const { albums } = await (await fetch(`${address}/api/state`)).json();
  assert.equal(albums.length, 3);
  // One change, so that the code that would clear the CDN and publish runs too.
  const deleted = await fetch(`${address}/api/photo`, {
    method: 'DELETE',
    headers: { Origin: address, 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: albums[0].photos[0].key }),
  });
  assert.deepEqual([deleted.status, await deleted.json()], [200, {}]);

  assert.notDeepEqual(readdirSync(demo.temp), []);
  demo.child.kill('SIGINT');
  assert.equal(await demo.exited, 0, demo.output());
  assert.deepEqual(demo.report(), { clients: [], poisoned: [] });
  assert.deepEqual(readdirSync(demo.temp), [], 'its folder was left behind');
});

test('the check above would see .env and a client', async (t) => {
  const script = join(tempDir(t), 'poisoned.js');
  const from = (path) => JSON.stringify(new URL(path, import.meta.url).href);
  writeFileSync(script.replace(/js$/, 'mjs'), [
    `import ${from('../env.js')};`,
    `import { createS3Client, createCloudFrontClient } from ${from('../s3client.js')};`,
    'createS3Client(); createCloudFrontClient();',
  ].join('\n'));

  const run = runWatched(t, script.replace(/js$/, 'mjs'));
  assert.equal(await run.exited, 0, run.output());
  const { clients, poisoned } = run.report();
  assert.deepEqual(clients, ['S3Client', 'CloudFrontClient']);
  assert.ok(poisoned.includes('POISONED'));
});

// ── what it offers ────────────────────────────────────────────────────────────

const setUp = async (t) => {
  const demo = await createDemo({ dir: tempDir(t), delayMs: 0 });
  await demo.service.start();
  t.after(() => demo.service.stop());

  const control = (name) => demo.handleOther({ method: 'POST', segments: ['demo', name] });
  const finished = async ({ jobId }) => {
    for (;;) {
      const job = (await demo.service.status()).jobs.find(({ id }) => id === jobId);
      if (job.state !== 'running') return job;
      await delay(2);
    }
  };
  const upload = async (album, filename) => {
    const body = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#a42' } }).jpeg().toBuffer();
    const { id } = await demo.service.stagePhoto({ album, filename, stream: Readable.from([body]) });
    return finished(await demo.service.startUpload({ album, ids: [id] }));
  };
  return { ...demo, control, finished, upload };
};

test('the demo rules out real AWS clients for the whole program', async (t) => {
  await setUp(t);
  assert.throws(createS3Client, /demo/);
  assert.throws(createCloudFrontClient, /demo/);
});

test('the demo has an album with an original waiting and one with a missing original', async (t) => {
  const { service, finished } = await setUp(t);
  const { albums, originals, interrupted } = await service.state();
  assert.deepEqual(albums.map(({ waiting }) => waiting).sort(), [0, 0, 1]);
  assert.deepEqual(albums.map(({ missingOriginals }) => missingOriginals).sort(), [0, 0, 1]);
  assert.equal(originals.count, 1);
  assert.ok(originals.bytes > 0);
  assert.deepEqual(interrupted, []);

  assert.equal((await finished(await service.startOriginals())).state, 'done');
  const after = await service.state();
  assert.equal(after.originals.count, 0);
  assert.equal(after.stagedBytes, 0);
});

test('the demo serves its images from memory', async (t) => {
  const { service, handleOther } = await setUp(t);
  const { albums } = await service.state();
  for (const { thumbnail, web } of albums.flatMap(({ photos }) => photos)) {
    for (const url of [thumbnail, web]) {
      // On the page's own address, whichever name it was opened with.
      assert.match(url, /^\/demo-images\//);
      const { type, body } = await handleOther({ method: 'GET', segments: url.split('/').slice(1) });
      assert.equal(type, 'image/jpeg');
      assert.ok((await sharp(body).metadata()).width > 0);
    }
  }
  assert.equal(await handleOther({ method: 'GET', segments: ['demo-images', 'nothing.jpg'] }), null);
  assert.equal(await handleOther({ method: 'GET', segments: ['demo-images', 'exif-cache.json'] }), null);
});

test('the demo can make the next upload fail, once', async (t) => {
  const { service, control, upload } = await setUp(t);
  const [{ id }] = (await service.state()).albums;
  await control('fail-next-upload');
  const failed = await upload(id, 'new.jpg');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.items[0].state, 'failed');
  assert.equal((await upload(id, 'other.jpg')).state, 'done');
});

test('the demo can expire the sign-in and restore it', async (t) => {
  const { service, control } = await setUp(t);
  await control('expire-sign-in');
  await assert.rejects(service.state(), { status: 401, code: 'sign-in', command: 'aws sso login --profile personal' });
  await control('sign-in');
  assert.equal((await service.state()).albums.length, 3);
});

test('the demo publishes nothing, and can fail to', async (t) => {
  const { service, control } = await setUp(t);
  const outcome = async () => {
    for (;;) {
      const { publish } = await service.status();
      if (publish.state !== 'running') return publish.state;
      await delay(2);
    }
  };
  await service.publish();
  assert.equal(await outcome(), 'idle');
  await control('expire-sign-in');
  await service.publish();
  assert.equal(await outcome(), 'failed');
});

test('the real admin has no demo addresses', () => {
  const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /handleOther|demo/i);
  assert.ok(existsSync(DEMO));
});
