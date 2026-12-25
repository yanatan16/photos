import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join } from 'path';
import sharp from 'sharp';
import { uploadPhotos, checkAndPublish, exifFromResults, publishSkipReason } from './uploadPhotos.js';
import { createPendingQueue } from './pendingOriginals.js';
import { createJsonStore } from './jsonStore.js';
import { createFakeS3 } from './testing/fakeS3.js';
import { tempDir, noLock } from './testing/tempDir.js';
import { uploadToS3 } from './upload.js';

// ── fixtures ──────────────────────────────────────────────────────────────────

const jpeg = () => sharp({ create: { width: 32, height: 24, channels: 3, background: '#468' } })
  .jpeg()
  .toBuffer();

// Everything that would reach AWS or the repo is replaced here, for every test.
const setUp = async (t, names, { seed = {}, broken = [] } = {}) => {
  const dir = tempDir(t);
  const image = await jpeg();
  const items = names.map((name) => {
    const filePath = join(dir, name);
    writeFileSync(filePath, broken.includes(name) ? 'not a photo' : image);
    return { filePath, key: `italy/${name}` };
  });

  const s3 = createFakeS3(seed);
  const exif = createJsonStore('exif-cache.json', {}, { client: s3.client, bucketName: 'bucket', lock: noLock });
  const queue = createPendingQueue({ path: join(dir, 'queue.json') });
  const cleared = [];
  const options = {
    client: s3.client,
    bucketName: 'bucket',
    items,
    queue,
    clear: async (keys) => { cleared.push(...keys); },
    updateExif: exif.update,
  };

  return { s3, exif, queue, items, cleared, options };
};

// Fails the upload of one object without uploadToS3's retry delays.
const failingSend = (failingKey) => async (client, bucketName, upload, hooks) => {
  if (upload.key === failingKey) throw new Error('socket hang up');
  return uploadToS3(client, bucketName, upload, hooks);
};

// ── uploadPhotos ──────────────────────────────────────────────────────────────

test('thumbnail lands before web, then the original is queued', async (t) => {
  const { options, items, queue, s3 } = await setUp(t, ['a.jpg']);
  const events = [];

  const { results, exifSaved } = await uploadPhotos({
    ...options,
    send: async (client, bucketName, upload, hooks) => {
      await uploadToS3(client, bucketName, upload, hooks);
      events.push(upload.key);
    },
    queue: { add: async (entry) => { events.push('queued'); await queue.add(entry); } },
  });

  assert.deepEqual(events, ['italy/.thumbnails/a.jpg', 'italy/.web/a.jpg', 'queued']);
  assert.deepEqual(queue.load(), [{ localPath: items[0].filePath, key: 'italy/a.jpg' }]);
  assert.deepEqual(results, [{ item: items[0] }]);
  assert.equal(exifSaved, true);
  assert.ok(s3.objects.has('italy/.web/a.jpg'));
});

test('a failed photo is not queued and gets no EXIF entry', async (t) => {
  const old = { 'italy/b.jpg': { iso: 'ISO 100' } };
  const { options, queue, exif } = await setUp(t, ['a.jpg', 'b.jpg'], {
    seed: { 'exif-cache.json': JSON.stringify(old) },
  });

  const { results } = await uploadPhotos({ ...options, send: failingSend('italy/.web/b.jpg') });

  assert.equal(results[1].error.message, 'socket hang up');
  assert.deepEqual(queue.load().map(entry => entry.key), ['italy/a.jpg']);
  assert.deepEqual(await exif.load(), { 'italy/a.jpg': {}, 'italy/b.jpg': { iso: 'ISO 100' } });
});

test('one bad photo does not stop the rest', async (t) => {
  const { options, items, queue } = await setUp(t, ['a.jpg', 'bad.jpg', 'c.jpg'], { broken: ['bad.jpg'] });
  const finished = [];

  const { results } = await uploadPhotos({
    ...options,
    concurrency: 1,
    hooks: { onFinish: (item, { error } = {}) => finished.push([item.key, Boolean(error)]) },
  });

  assert.deepEqual(results.map(result => Boolean(result.error)), [false, true, false]);
  assert.equal(results[1].item, items[1]);
  assert.deepEqual(finished, [['italy/a.jpg', false], ['italy/bad.jpg', true], ['italy/c.jpg', false]]);
  assert.deepEqual(queue.load().map(entry => entry.key), ['italy/a.jpg', 'italy/c.jpg']);
});

test('the hooks follow one photo from start to finish', async (t) => {
  const { options } = await setUp(t, ['a.jpg']);
  const seen = [];
  let total;
  let loaded;

  await uploadPhotos({
    ...options,
    hooks: {
      onStart: () => seen.push('start'),
      onNote: (item, note) => seen.push(note),
      onTotal: (item, bytes) => { total = bytes; },
      onProgress: (item, bytes) => { loaded = bytes; },
      onFinish: () => seen.push('finish'),
    },
  });

  assert.deepEqual(seen, ['start', 'resizing', 'uploading', 'finish']);
  assert.ok(total > 0);
  assert.equal(loaded, total);
});

test('replaced keys clear both small versions from the CDN', async (t) => {
  const { options, cleared } = await setUp(t, ['a.jpg', 'b.jpg', 'c.jpg']);

  // b.jpg fails after its thumbnail may already have changed.
  await uploadPhotos({
    ...options,
    replacedKeys: new Set(['italy/a.jpg', 'italy/b.jpg']),
    send: failingSend('italy/.web/b.jpg'),
  });

  assert.deepEqual(cleared, [
    'italy/.thumbnails/a.jpg', 'italy/.web/a.jpg',
    'italy/.thumbnails/b.jpg', 'italy/.web/b.jpg',
  ]);
});

test('an EXIF cache that cannot be saved is reported, not thrown', async (t) => {
  const { options } = await setUp(t, ['a.jpg']);
  let attempts = 0;

  const { results, exifSaved, exifError } = await uploadPhotos({
    ...options,
    updateExif: async () => { attempts += 1; throw new Error('access denied'); },
  });

  assert.equal(results[0].error, undefined);
  assert.equal(exifSaved, false);
  assert.equal(exifError.message, 'access denied');
  assert.equal(attempts, 4);
});

// ── checkAndPublish ───────────────────────────────────────────────────────────

const album = ({ cached, ...outcome } = {}) => {
  const s3 = createFakeS3({
    'italy/.web/a.jpg': 'w',
    'exif-cache.json': JSON.stringify(cached ?? { 'italy/a.jpg': {} }),
  });
  return { client: s3.client, bucketName: 'bucket', album: 'italy', failureCount: 0, ...outcome };
};

test('a complete album is published', async () => {
  let published = 0;

  const outcome = await checkAndPublish({ ...album(), publish: async () => { published += 1; } });

  assert.deepEqual(outcome, { published: true, reason: null });
  assert.equal(published, 1);
});

test('an incomplete album is not published and says why', async (t) => {
  const error = t.mock.method(console, 'error', () => {});
  const before = process.exitCode;
  let published = false;

  const outcome = await checkAndPublish({
    ...album({ cached: {} }),
    publish: async () => { published = true; },
  });

  assert.equal(outcome.published, false);
  assert.match(outcome.reason, /1 photo\(s\) in this album lack camera details/);
  assert.equal(outcome.missing, 1);
  assert.equal(published, false);
  // The admin server calls this too, so it neither prints nor marks the process.
  assert.equal(error.mock.callCount(), 0);
  assert.equal(process.exitCode, before);
});

test('a failed publish is thrown, unlike an incomplete album', async () => {
  await assert.rejects(
    checkAndPublish({ ...album(), publish: async () => { throw new Error('no albums'); } }),
    /no albums/,
  );
});

// ── exifFromResults ───────────────────────────────────────────────────────────

const uploaded = (key, exif) => ({ item: { key }, value: { key, exif } });
const failed = (key) => ({ item: { key }, error: new Error('socket hang up') });

test('exifFromResults keys each uploaded photo to its metadata', () => {
  const results = [
    uploaded('iceland-2026/a.jpg', { camera: 'FUJIFILM X-T5' }),
    uploaded('iceland-2026/b.jpg', { camera: 'FUJIFILM X100V' }),
  ];

  assert.deepEqual(exifFromResults(results), {
    'iceland-2026/a.jpg': { camera: 'FUJIFILM X-T5' },
    'iceland-2026/b.jpg': { camera: 'FUJIFILM X100V' },
  });
});

// A photo whose upload failed has nothing in S3 to describe. Caching its EXIF
// would make process.js consider it done and never backfill the retry.
test('exifFromResults drops photos that failed to upload', () => {
  const results = [uploaded('a/one.jpg', { iso: 'ISO 400' }), failed('a/two.jpg')];

  assert.deepEqual(exifFromResults(results), { 'a/one.jpg': { iso: 'ISO 400' } });
});

// An EXIF-less photo caches `{}` on purpose — it stops process.js range-fetching
// a photo that has nothing to find, on every future run.
test('exifFromResults keeps an empty result for a photo with no EXIF', () => {
  assert.deepEqual(exifFromResults([uploaded('a/bare.jpg', {})]), { 'a/bare.jpg': {} });
});

test('exifFromResults returns nothing for an empty run', () => {
  assert.deepEqual(exifFromResults([]), {});
});

// ── publishSkipReason ─────────────────────────────────────────────────────────

// An album as the bucket lists it: derivatives only, originals still queued.
const listed = (...names) => new Set(
  names.flatMap(name => [`italy/.thumbnails/${name}`, `italy/.web/${name}`]),
);
const cached = (...names) => Object.fromEntries(names.map(name => [`italy/${name}`, { iso: 'ISO 400' }]));

const reasonFor = (overrides) => publishSkipReason({
  failureCount: 0,
  exifSaved: true,
  presentKeys: listed('a.jpg', 'b.jpg'),
  exifCache: cached('a.jpg', 'b.jpg'),
  ...overrides,
});

test('publishSkipReason clears an album whose photos all have camera details', () => {
  assert.equal(reasonFor({}), null);
});

test('publishSkipReason counts an empty entry as camera details', () => {
  assert.equal(reasonFor({ exifCache: { 'italy/a.jpg': {}, 'italy/b.jpg': {} } }), null);
});

// Without EXIF, the album list dates a photo from S3's LastModified, so the
// album publishes mis-sorted and can take the wrong cover.
test('publishSkipReason holds back an album with a photo lacking camera details', () => {
  const reason = reasonFor({ exifCache: cached('a.jpg') });

  assert.match(reason, /1 photo\(s\) in this album lack camera details/);
  assert.match(reason, /npm run process/);
});

test('publishSkipReason holds back a run with failed photos', () => {
  const reason = reasonFor({ failureCount: 2 });

  assert.match(reason, /2 photo\(s\) failed/);
  assert.match(reason, /Re-run the same command/);
});

test('publishSkipReason mentions failed photos and missing camera details together', () => {
  const reason = reasonFor({ failureCount: 1, exifSaved: false, exifCache: {} });

  assert.match(reason, /1 photo\(s\) failed/);
  assert.match(reason, /2 photo\(s\) in this album lack camera details/);
  assert.match(reason, /npm run process/);
});

// A re-upload leaves the old entry in place, so only the failed save shows that
// it is out of date.
test('publishSkipReason holds back a run whose EXIF save failed', () => {
  assert.match(reasonFor({ exifSaved: false }), /EXIF was not cached/);
});

test('publishSkipReason holds back when the album could not be checked', () => {
  const reason = publishSkipReason({ failureCount: 1, checkError: new Error('socket hang up') });

  assert.match(reason, /1 photo\(s\) failed/);
  assert.match(reason, /Could not check/);
  assert.match(reason, /socket hang up/);
});

test('a CDN that cannot be cleared is returned, and EXIF is still saved', async (t) => {
  const { options, exif } = await setUp(t, ['a.jpg']);
  const before = process.exitCode;

  const { results, exifSaved, cdnError } = await uploadPhotos({
    ...options,
    replacedKeys: new Set(['italy/a.jpg']),
    clear: async () => { throw new Error('Throttling'); },
  });

  assert.equal(cdnError.message, 'Throttling');
  assert.equal(results[0].error, undefined);
  assert.equal(exifSaved, true);
  assert.deepEqual(await exif.load(), { 'italy/a.jpg': {} });
  assert.equal(process.exitCode, before);
});

test('the retry options reach the uploads and the EXIF save', async (t) => {
  const { options } = await setUp(t, ['a.jpg']);
  const retry = { baseDelayMs: 1, shouldRetry: () => false };
  let saves = 0;
  let given;

  const { exifSaved } = await uploadPhotos({
    ...options,
    retry,
    send: async (client, bucketName, upload, hooks) => { given = hooks.retry; },
    updateExif: async () => { saves += 1; throw new Error('expired'); },
  });

  assert.equal(given, retry);
  assert.equal(exifSaved, false);
  assert.equal(saves, 1);
});

test('an album that could not be checked says what stopped it', async () => {
  const s3 = createFakeS3();
  const error = new Error('expired');
  s3.failOn('GetObjectCommand', 'exif-cache.json', error);

  const outcome = await checkAndPublish({
    client: s3.client, bucketName: 'bucket', album: 'italy', failureCount: 0, publish: assert.fail,
  });

  assert.equal(outcome.published, false);
  assert.equal(outcome.checkError, error);
});
