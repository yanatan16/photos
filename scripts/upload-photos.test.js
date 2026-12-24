import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, publishIfComplete, reportUpload } from './upload-photos.js';
import { createFakeS3 } from './testing/fakeS3.js';

// ── parseArgs ─────────────────────────────────────────────────────────────────

test('parseArgs splits the album from the paths', () => {
  assert.deepEqual(parseArgs(['iceland-2026', 'a.jpg', 'b.jpg']), {
    folder: 'iceland-2026',
    paths: ['a.jpg', 'b.jpg'],
    concurrency: 6,
    force: false,
    deploy: false,
  });
});

test('parseArgs accepts a single directory path', () => {
  assert.deepEqual(parseArgs(['iceland-2026', '~/Pictures/Export']).paths, ['~/Pictures/Export']);
});

test('parseArgs honours --concurrency in any position', () => {
  assert.equal(parseArgs(['--concurrency', '3', 'album', 'a.jpg']).concurrency, 3);
  assert.equal(parseArgs(['album', '--concurrency', '3', 'a.jpg']).concurrency, 3);
  assert.deepEqual(parseArgs(['album', '--concurrency', '3', 'a.jpg']).paths, ['a.jpg']);
});

test('parseArgs honours --force in any position without consuming a path', () => {
  assert.equal(parseArgs(['--force', 'album', 'a.jpg']).force, true);
  assert.equal(parseArgs(['album', '--force', 'a.jpg']).force, true);
  assert.deepEqual(parseArgs(['album', '--force', 'a.jpg']).paths, ['a.jpg']);
});

test('parseArgs combines --force and --concurrency', () => {
  const parsed = parseArgs(['--force', '--concurrency', '2', 'album', 'dir']);

  assert.equal(parsed.force, true);
  assert.equal(parsed.concurrency, 2);
  assert.deepEqual(parsed.paths, ['dir']);
});

test('parseArgs rejects a missing album or path list', () => {
  assert.throws(() => parseArgs([]), /Usage:/);
  assert.throws(() => parseArgs(['album']), /Usage:/);
  assert.throws(() => parseArgs(['--force', 'album']), /Usage:/);
});

test('parseArgs rejects an invalid concurrency', () => {
  assert.throws(() => parseArgs(['--concurrency', '0', 'album', 'a.jpg']), /positive integer/);
});

test('parseArgs honours --deploy in any position without consuming a path', () => {
  assert.equal(parseArgs(['--deploy', 'album', 'a.jpg']).deploy, true);
  assert.equal(parseArgs(['album', '--deploy', 'a.jpg']).deploy, true);
  assert.deepEqual(parseArgs(['album', '--deploy', 'a.jpg']).paths, ['a.jpg']);
});

test('parseArgs combines every flag at once', () => {
  const parsed = parseArgs(['--deploy', '--force', '--concurrency', '2', 'album', 'dir']);

  assert.equal(parsed.deploy, true);
  assert.equal(parsed.force, true);
  assert.equal(parsed.concurrency, 2);
  assert.deepEqual(parsed.paths, ['dir']);
});

test('parseArgs defaults deploy to off', () => {
  assert.equal(parseArgs(['album', 'a.jpg']).deploy, false);
});

test('parseArgs rejects a missing path list once --deploy is removed', () => {
  assert.throws(() => parseArgs(['--deploy', 'album']), /Usage:/);
});

// ── publishIfComplete ─────────────────────────────────────────────────────────

// An album as the bucket lists it: derivatives only, originals still queued.
const listed = (...names) => new Set(
  names.flatMap(name => [`italy/.thumbnails/${name}`, `italy/.web/${name}`]),
);
const cached = (...names) => Object.fromEntries(names.map(name => [`italy/${name}`, { iso: 'ISO 400' }]));

const bucketWith = async (presentKeys, loadCache) => {
  const s3 = createFakeS3(Object.fromEntries([...presentKeys].map(key => [key, 'x'])));
  try {
    s3.objects.set('exif-cache.json', Buffer.from(JSON.stringify(await loadCache())));
  } catch (error) {
    s3.failOn('GetObjectCommand', 'exif-cache.json', error);
  }
  return s3;
};

const attempt = async (t, { presentKeys, loadCache, ...outcome }) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  const error = t.mock.method(console, 'error', () => {});
  let published = false;

  await publishIfComplete({
    failureCount: 0,
    ...outcome,
    client: (await bucketWith(presentKeys, loadCache)).client,
    bucketName: 'bucket',
    album: 'italy',
    publish: async () => { published = true; },
  });

  const result = {
    published,
    exitCode: process.exitCode,
    message: error.mock.calls.map(call => call.arguments[0]).join('\n'),
  };
  process.exitCode = before;
  return result;
};

// The already-uploaded path has no outcome of its own: the bucket and the cache
// are all there is to go on.
test('publishIfComplete publishes an already uploaded album that is complete', async (t) => {
  const { published, message } = await attempt(t, {
    presentKeys: listed('a.jpg'),
    loadCache: async () => cached('a.jpg'),
  });

  assert.equal(published, true);
  assert.equal(message, '');
});

test('publishIfComplete holds back an already uploaded album whose EXIF save had failed', async (t) => {
  const { published, exitCode, message } = await attempt(t, {
    presentKeys: listed('a.jpg', 'b.jpg'),
    loadCache: async () => ({}),
  });

  assert.equal(published, false);
  assert.equal(exitCode, 1);
  assert.match(message, /Not publishing: 2 photo\(s\)/);
});

// The interrupted run uploaded a.jpg and never cached it; the re-run uploaded
// and cached only b.jpg.
test('publishIfComplete holds back a resumed upload missing the earlier EXIF', async (t) => {
  const { published, message } = await attempt(t, {
    exifSaved: true,
    presentKeys: listed('a.jpg', 'b.jpg'),
    loadCache: async () => cached('b.jpg'),
  });

  assert.equal(published, false);
  assert.match(message, /1 photo\(s\) in this album lack camera details/);
});

test('publishIfComplete does not publish when the cache cannot be read', async (t) => {
  const { published, exitCode, message } = await attempt(t, {
    presentKeys: listed('a.jpg'),
    loadCache: async () => { throw new Error('socket hang up'); },
  });

  assert.equal(published, false);
  assert.equal(exitCode, 1);
  assert.match(message, /Could not check.*socket hang up/s);
});

// ── reportUpload ──────────────────────────────────────────────────────────────

const failed = (key) => ({ item: { key }, error: new Error('socket hang up') });

test('a damaged queue does not hide failures or stop the publish decision', async (t) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  let decided = false;

  await reportUpload({
    failures: [failed('a/two.jpg')],
    queue: { load: () => { throw new Error('the queue is damaged'); } },
    publish: async () => { decided = true; },
  });

  assert.equal(decided, true);
  assert.equal(process.exitCode, 1);
  const printed = error.mock.calls.map(call => call.arguments[0]).join('\n');
  assert.match(printed, /a\/two\.jpg: socket hang up[\s\S]*the queue is damaged/);
  process.exitCode = before;
});

test('a damaged queue is still reported when the publish throws', async (t) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});

  await assert.rejects(reportUpload({
    failures: [],
    queue: { load: () => { throw new Error('the queue is damaged'); } },
    publish: async () => { throw new Error('publish broke'); },
  }), /publish broke/);

  assert.equal(process.exitCode, 1);
  assert.match(error.mock.calls.map(call => call.arguments[0]).join('\n'), /the queue is damaged/);
  process.exitCode = before;
});
