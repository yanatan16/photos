import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'fs';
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

test('a file that cannot be looked at stays queued and fails alone', async (t) => {
  const { dir, s3, queue, file, options } = await setUp(t);
  const unreadable = await queued(queue, 'italy/b.jpg', file('locked/b.jpg'));
  await queued(queue, 'italy/a.jpg', file('Export/a.jpg'));
  chmodSync(join(dir, 'locked'), 0);
  const finished = [];

  const { results, dropped } = await uploadOriginals({
    ...options,
    hooks: { onFinish: (item, { error } = {}) => finished.push([item.key, error?.cause.code]) },
  }).finally(() => chmodSync(join(dir, 'locked'), 0o700));

  assert.deepEqual(dropped, []);
  assert.deepEqual(results.map(({ item, error }) => [item.key, error?.cause.code]), [['italy/b.jpg', 'EACCES'], ['italy/a.jpg', undefined]]);
  assert.deepEqual(finished, [['italy/b.jpg', 'EACCES'], ['italy/a.jpg', undefined]]);
  assert.deepEqual(queue.load(), [unreadable]);
  assert.deepEqual([...s3.objects.keys()], ['italy/a.jpg']);
});

test('an upload is not confirmed when the size of the local file is unknown', async (t) => {
  const { dir, s3, queue, file, removed, options } = await setUp(t);
  const entry = await queued(queue, 'italy/a.jpg', file('staged/a.jpg'));

  for (const spoil of [() => chmodSync(join(dir, 'staged'), 0), () => unlinkSync(entry.localPath)]) {
    chmodSync(join(dir, 'staged'), 0o700);
    const { results } = await uploadOriginals({
      ...options,
      client: { send: async (command) => {
        const answer = await s3.client.send(command);
        // Neither side says how many bytes it has.
        return command.constructor.name === 'HeadObjectCommand' ? { ...answer, ContentLength: undefined } : answer;
      } },
      send: async () => { s3.objects.set('italy/a.jpg', Buffer.from('original')); spoil(); },
    }).finally(() => chmodSync(join(dir, 'staged'), 0o700));
    assert.ok(results[0].error);
    assert.deepEqual(queue.load(), [entry]);
  }
  assert.deepEqual(removed, []);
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

// An album rename re-keys the queue, perhaps from another program.
test('an entry re-keyed mid-upload keeps its staged copy', async (t) => {
  const { queue, file, removed, options } = await setUp(t);
  const localPath = file('staged/1/a.jpg');
  await queued(queue, 'italy/a.jpg', localPath);

  const { results } = await uploadOriginals({
    ...options,
    send: async (client, bucketName, upload, hooks) => {
      await queue.update(() => [{ localPath, key: 'rome/a.jpg' }]);
      await uploadToS3(client, bucketName, upload, hooks);
    },
  });

  assert.equal(results[0].error, undefined);
  assert.deepEqual(queue.load(), [{ localPath, key: 'rome/a.jpg' }]);
  assert.deepEqual(removed, []);
  assert.equal(existsSync(localPath), true);
});

test('a rejected upload keeps the queue entry and the staged copy', async (t) => {
  const { queue, file, removed, options } = await setUp(t);
  const localPath = file('staged/1/a.jpg');
  const entry = await queued(queue, 'italy/a.jpg', localPath);

  const { results } = await uploadOriginals({
    ...options,
    send: async () => { throw new Error('socket hang up'); },
  });

  assert.equal(results[0].error.message, 'socket hang up');
  assert.deepEqual(queue.load(), [entry]);
  assert.deepEqual(removed, []);
  assert.equal(existsSync(localPath), true);
});

test('an upload that cannot be checked keeps the queue entry and the staged copy', async (t) => {
  const { s3, queue, file, removed, options } = await setUp(t);
  const localPath = file('staged/1/a.jpg');
  const entry = await queued(queue, 'italy/a.jpg', localPath);
  const cause = new Error('socket hang up');
  s3.failOn('HeadObjectCommand', 'italy/a.jpg', cause);

  const { results } = await uploadOriginals(options);

  assert.equal(results[0].error.message, 'uploaded, but S3 could not be checked: socket hang up');
  assert.equal(results[0].error.cause, cause);
  assert.deepEqual(queue.load(), [entry]);
  assert.deepEqual(removed, []);
  assert.equal(existsSync(localPath), true);
});

test('a CDN that cannot be cleared is returned with the results', async (t) => {
  const { queue, file, options } = await setUp(t, { seed: { 'italy/a.jpg': 'older' } });
  await queued(queue, 'italy/a.jpg', file('Export/a.jpg'));
  const before = process.exitCode;

  const { results, cdnError } = await uploadOriginals({
    ...options,
    clear: async () => { throw new Error('Throttling'); },
  });

  assert.equal(cdnError.message, 'Throttling');
  assert.equal(results[0].error, undefined);
  assert.equal(process.exitCode, before);
});

test('missing files are named even if the queue cannot drop them', async (t) => {
  const { dir, options } = await setUp(t);
  const entry = { key: 'italy/gone.jpg', localPath: join(dir, 'gone.jpg') };
  let named;

  await assert.rejects(uploadOriginals({
    ...options,
    entries: [entry],
    queue: { removeEntry: async () => { throw new Error('disk full'); } },
    hooks: { onPlan: ({ dropped }) => { named = dropped; } },
  }), /disk full/);

  assert.deepEqual(named, [entry]);
});

// A command reports its items only once it knows the upload can start.
test('onUploads follows the listing, and its hooks are used for the items', async (t) => {
  const { s3, queue, file, options } = await setUp(t);
  await queued(queue, 'italy/a.jpg', file('Export/a.jpg'));
  s3.failOn('ListObjectsV2Command', 'italy/', new Error('access denied'));
  const calls = [];
  const hooks = {
    onUploads: (items) => {
      calls.push(`uploads ${items.length}`);
      return { onStart: () => calls.push('start'), onFinish: () => calls.push('finish') };
    },
  };

  await assert.rejects(uploadOriginals({ ...options, hooks }), /access denied/);
  assert.deepEqual(calls, []);

  s3.failOn('ListObjectsV2Command', 'italy/', null);
  await uploadOriginals({ ...options, hooks });
  assert.deepEqual(calls, ['uploads 1', 'start', 'finish']);
});

// So that nothing needs a bucket when there is nothing to send to it.
test('a bucket name given as a function is asked for only when there is something to upload', async (t) => {
  const { dir, s3, queue, file, options } = await setUp(t);
  const bucketName = () => { throw new Error('Missing PHOTOS_BUCKET'); };
  await queued(queue, 'italy/gone.jpg', join(dir, 'gone.jpg'));

  const { dropped } = await uploadOriginals({ ...options, bucketName });
  assert.equal(dropped.length, 1);
  assert.deepEqual(queue.load(), []);

  await queued(queue, 'italy/a.jpg', file('Export/a.jpg'));
  await assert.rejects(uploadOriginals({ ...options, bucketName }), /Missing PHOTOS_BUCKET/);
  assert.equal(s3.objects.size, 0);
});

test('the retry options reach the upload', async (t) => {
  const { queue, file, options } = await setUp(t);
  await queued(queue, 'italy/a.jpg', file('a.jpg'));
  const retry = { shouldRetry: () => false };
  let given;

  await uploadOriginals({
    ...options,
    retry,
    send: async (client, bucketName, upload, hooks) => { given = hooks.retry; },
  });

  assert.equal(given, retry);
});

test('a staged copy that cannot be removed is still noted at the end', async (t) => {
  const { queue, file, options } = await setUp(t);
  await queued(queue, 'italy/a.jpg', file('staged/1/a.jpg'));
  const outcomes = [];

  await uploadOriginals({
    ...options,
    removeStaged: async () => { throw new Error('EPERM'); },
    hooks: { onFinish: (item, outcome) => outcomes.push(outcome) },
  });

  assert.deepEqual(outcomes, [{ note: 'staged copy not removed: EPERM' }]);
});
