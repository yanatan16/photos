import { test } from 'node:test';
import assert from 'node:assert/strict';
import { removeKey, clearCoverIfMatches, deletePhoto } from './deletePhoto.js';
import { createFakeS3 } from './testing/fakeS3.js';
import { noLock } from './testing/tempDir.js';

test('removeKey drops the matching key', () => {
  assert.deepEqual(removeKey(['x/a.jpg', 'y/b.jpg'], 'x/a.jpg'), ['y/b.jpg']);
});

test('removeKey leaves the list unchanged when key is absent', () => {
  assert.deepEqual(removeKey(['y/b.jpg'], 'x/a.jpg'), ['y/b.jpg']);
});

test('clearCoverIfMatches removes the album entry when the cover matches', () => {
  assert.deepEqual(clearCoverIfMatches({ a: 'x.jpg', b: 'y.jpg' }, 'a', 'x.jpg'), { b: 'y.jpg' });
});

test('clearCoverIfMatches returns the same object when the filename differs', () => {
  const covers = { a: 'x.jpg' };
  assert.equal(clearCoverIfMatches(covers, 'a', 'z.jpg'), covers);
});

test('clearCoverIfMatches returns the same object when the album is absent', () => {
  const covers = { a: 'x.jpg' };
  assert.equal(clearCoverIfMatches(covers, 'missing', 'x.jpg'), covers);
});

// ── deletePhoto ───────────────────────────────────────────────────────────────

const setup = ({ queue } = {}) => {
  const s3 = createFakeS3({
    'a/x.jpg': 'o', 'a/.thumbnails/x.jpg': 't', 'a/.web/x.jpg': 'w',
    'favorites.json': '["a/x.jpg","a/y.jpg"]',
    'album-covers.json': '{"a":"x.jpg"}',
    'lens-overrides.json': '{"a/x.jpg":"35mm"}',
    'exif-cache.json': '{"a/x.jpg":{"iso":"ISO 100"},"a/y.jpg":{}}',
  });
  const cleared = [];
  const removed = [];
  const run = () => deletePhoto('a/x.jpg', {
    client: s3.client,
    bucketName: 'bucket',
    clear: async (keys) => { cleared.push(...keys); },
    queue: queue ?? { load: () => [], remove: async (key) => { removed.push(key); } },
    lock: noLock,
  });
  const json = (key) => JSON.parse(s3.objects.get(key).toString());
  return { s3, run, cleared, removed, json };
};

const OBJECTS = ['a/x.jpg', 'a/.thumbnails/x.jpg', 'a/.web/x.jpg'];

test('deletePhoto removes the objects and every reference, including the EXIF entry', async () => {
  const { s3, run, cleared, removed, json } = setup();

  await run();

  for (const key of OBJECTS) assert.equal(s3.objects.has(key), false);
  assert.deepEqual(cleared, OBJECTS);
  assert.deepEqual(removed, ['a/x.jpg']);
  assert.deepEqual(json('favorites.json'), ['a/y.jpg']);
  assert.deepEqual(json('album-covers.json'), {});
  assert.deepEqual(json('lens-overrides.json'), {});
  assert.deepEqual(json('exif-cache.json'), { 'a/y.jpg': {} });
});

test('deletePhoto clears the CDN even when a delete fails partway', async () => {
  const { s3, run, cleared } = setup();
  s3.failOn('DeleteObjectCommand', 'a/.web/x.jpg', new Error('socket hang up'));

  await assert.rejects(run(), /socket hang up/);

  assert.deepEqual(cleared, OBJECTS);
});

test('deletePhoto deletes nothing when the queue cannot be read', async () => {
  const { s3, run } = setup({ queue: { load: () => { throw new Error('damaged queue'); } } });

  await assert.rejects(run(), /damaged queue/);

  for (const key of OBJECTS) assert.equal(s3.objects.has(key), true);
});

test('a cleanup that fails says the files are gone, and deleting again finishes it', async () => {
  let fails = true;
  const queue = {
    load: () => [],
    remove: async () => { if (fails) throw new Error('ENOSPC'); },
  };
  const { run, json } = setup({ queue });

  await assert.rejects(run(), /a\/x\.jpg.*files are deleted.*cleanup is unfinished.*ENOSPC.*Delete it again/s);

  fails = false;
  await run();
  assert.deepEqual(json('favorites.json'), ['a/y.jpg']);
});
