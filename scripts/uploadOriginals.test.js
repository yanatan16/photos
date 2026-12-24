import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { uploadOriginals, replacedKeys } from './uploadOriginals.js';
import { createPendingQueue } from './pendingOriginals.js';
import { createFakeS3 } from './testing/fakeS3.js';
import { tempDir } from './testing/tempDir.js';
import { uploadToS3 } from './upload.js';

// ── fixtures ──────────────────────────────────────────────────────────────────

// Everything that would reach AWS or the repo is replaced here, for every test.
const setUp = async (t, { seed = {} } = {}) => {
  const dir = tempDir(t);
  const s3 = createFakeS3(seed);
  const queue = createPendingQueue({ path: join(dir, 'queue.json') });
  const cleared = [];
  const removed = [];

  const file = (path, body = 'original') => {
    const localPath = join(dir, path);
    mkdirSync(dirname(localPath), { recursive: true });
    writeFileSync(localPath, body);
    return localPath;
  };

  const options = {
    client: s3.client,
    bucketName: 'bucket',
    queue,
    clear: async (keys) => { cleared.push(...keys); },
    isStaged: (path) => path.startsWith(join(dir, 'staged')),
    removeStaged: async (path) => { removed.push(path); unlinkSync(path); },
  };

  return { dir, s3, queue, cleared, removed, file, options };
};

const queued = async (queue, key, localPath) => {
  const entry = { localPath, key };
  await queue.add(entry);
  return entry;
};

// An upload that resolves having stored something else.
const truncatingSend = (s3) => async (client, bucketName, { key }) => { s3.objects.set(key, Buffer.from('orig')); };

// ── uploadOriginals ───────────────────────────────────────────────────────────

test('a confirmed original leaves the queue, then its staged copy is removed', async (t) => {
  const { s3, queue, file, options } = await setUp(t);
  const localPath = file('staged/1/a.jpg');
  await queued(queue, 'italy/a.jpg', localPath);
  let queueAtRemoval;

  const { results, dropped } = await uploadOriginals({
    ...options,
    removeStaged: async (path) => { queueAtRemoval = queue.load(); await options.removeStaged(path); },
  });

  assert.equal(s3.objects.get('italy/a.jpg').toString(), 'original');
  assert.deepEqual(results.map(result => [result.item.key, result.error]), [['italy/a.jpg', undefined]]);
  assert.deepEqual(dropped, []);
  assert.deepEqual(queueAtRemoval, []);
  assert.equal(existsSync(localPath), false);
});

test('a size mismatch after upload keeps the queue entry and the staged copy', async (t) => {
  const { s3, queue, file, removed, cleared, options } = await setUp(t, { seed: { 'italy/a.jpg': 'older' } });
  const localPath = file('staged/1/a.jpg');
  const entry = await queued(queue, 'italy/a.jpg', localPath);

  const { results } = await uploadOriginals({ ...options, send: truncatingSend(s3) });

  assert.match(results[0].error.message, /4 bytes.*8/);
  assert.deepEqual(queue.load(), [entry]);
  assert.deepEqual(removed, []);
  assert.equal(existsSync(localPath), true);
  // The object was still replaced.
  assert.deepEqual(cleared, ['italy/a.jpg']);
});

test('a photo replaced mid-upload keeps its newer entry and staged copy', async (t) => {
  const { queue, file, options } = await setUp(t);
  const older = file('staged/1/a.jpg');
  const newer = file('staged/2/a.jpg', 'newer original');
  await queued(queue, 'italy/a.jpg', older);

  await uploadOriginals({
    ...options,
    send: async (client, bucketName, upload, hooks) => {
      await queued(queue, 'italy/a.jpg', newer);
      await uploadToS3(client, bucketName, upload, hooks);
    },
  });

  assert.deepEqual(queue.load(), [{ localPath: newer, key: 'italy/a.jpg' }]);
  assert.equal(existsSync(newer), true);
  assert.equal(existsSync(older), false);
});

test('a file that is not staged is never deleted', async (t) => {
  const { queue, file, removed, options } = await setUp(t);
  const localPath = file('Export/a.jpg');
  await queued(queue, 'italy/a.jpg', localPath);

  await uploadOriginals(options);

  assert.deepEqual(queue.load(), []);
  assert.deepEqual(removed, []);
  assert.equal(existsSync(localPath), true);
});

test('a queue that cannot be updated keeps the staged copy', async (t) => {
  const { queue, file, removed, options } = await setUp(t);
  const entry = await queued(queue, 'italy/a.jpg', file('staged/1/a.jpg'));

  const { results } = await uploadOriginals({
    ...options,
    entries: [entry],
    queue: { removeEntry: async () => { throw new Error('disk full'); } },
  });

  assert.equal(results[0].error.message, 'uploaded, but failed to update the queue: disk full');
  assert.deepEqual(removed, []);
});

test('a staged copy that cannot be removed does not fail a confirmed upload', async (t) => {
  const { queue, file, options } = await setUp(t);
  await queued(queue, 'italy/a.jpg', file('staged/1/a.jpg'));

  const { results } = await uploadOriginals({
    ...options,
    removeStaged: async () => { throw new Error('permission denied'); },
  });

  assert.equal(results[0].error, undefined);
  assert.deepEqual(queue.load(), []);
});

test('a missing local file is dropped and reported', async (t) => {
  const { dir, s3, queue, file, options } = await setUp(t);
  const gone = await queued(queue, 'italy/gone.jpg', join(dir, 'gone.jpg'));
  await queued(queue, 'italy/a.jpg', file('Export/a.jpg'));
  let plan;

  const { results, dropped } = await uploadOriginals({
    ...options,
    hooks: { onPlan: (planned) => { plan = planned; } },
  });

  assert.deepEqual(dropped, [gone]);
  assert.deepEqual(plan.dropped, [gone]);
  assert.deepEqual(plan.items.map(item => [item.key, item.totalBytes]), [['italy/a.jpg', 8]]);
  assert.deepEqual(results.map(result => result.item.key), ['italy/a.jpg']);
  assert.deepEqual(queue.load(), []);
  assert.deepEqual([...s3.objects.keys()], ['italy/a.jpg']);
});

test('only an original that overwrote one is cleared from the CDN', async (t) => {
  const { queue, file, cleared, options } = await setUp(t, { seed: { 'italy/old.jpg': 'older' } });
  await queued(queue, 'italy/old.jpg', file('Export/old.jpg'));
  await queued(queue, 'italy/new.jpg', file('Export/new.jpg'));

  await uploadOriginals(options);

  assert.deepEqual(cleared, ['italy/old.jpg']);
});

// ── replacedKeys ──────────────────────────────────────────────────────────────

test('replacedKeys picks the uploads that overwrote an object', () => {
  const present = new Set(['a/old.jpg', 'a/.web/new.jpg', 'b/old 1.jpg']);

  assert.deepEqual(
    replacedKeys(['a/old.jpg', 'a/new.jpg', 'b/old 1.jpg'], present),
    ['a/old.jpg', 'b/old 1.jpg'],
  );
});

// An existing object whose upload failed was not replaced, so it is not listed.
test('replacedKeys ignores existing objects that were not uploaded', () => {
  assert.deepEqual(replacedKeys([], new Set(['a/old.jpg'])), []);
});
