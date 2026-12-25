import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createFileLock } from './fileLock.js';
import { createPendingQueue } from './pendingOriginals.js';
import { createFakeS3 } from './testing/fakeS3.js';
import { tempDir } from './testing/tempDir.js';
import { reportPending, uploadPending } from './upload-originals.js';
import { uploadOriginals } from './uploadOriginals.js';

// The whole command, with everything it would reach replaced.
const setUp = async (t) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  t.mock.method(console, 'log', () => {});
  const printed = t.mock.method(console, 'error', () => {});

  const dir = tempDir(t);
  const s3 = createFakeS3();
  const queue = createPendingQueue({ path: join(dir, 'queue.json') });
  const lock = createFileLock({ path: join(dir, 'originals.lock'), timeoutMs: 0 });
  const recordPath = join(dir, 'rename.json');
  const uploads = [];
  const run = () => uploadPending({
    queue,
    lock,
    recordPath,
    upload: (options) => {
      uploads.push(options);
      return uploadOriginals({ client: s3.client, bucketName: 'bucket', clear: async () => {}, ...options });
    },
  });
  return { dir, s3, queue, lock, recordPath, uploads, run, errors: () => printed.mock.calls.map(call => call.arguments[0]).join('\n') };
};

test('nothing is uploaded while a rename is unfinished, and the lock is let go', async (t) => {
  const { dir, queue, lock, recordPath, uploads, run } = await setUp(t);
  await queue.add({ key: 'other/a.jpg', localPath: join(dir, 'a.jpg') });
  writeFileSync(recordPath, '{"from":"fall","to":"autumn"}');

  await assert.rejects(run(), /"fall" to "autumn" is unfinished\. Finish it first/);

  assert.deepEqual(uploads, []);
  assert.equal(queue.load().length, 1);
  (await lock())();
});

test('a file that cannot be looked at is a failure that stays queued', async (t) => {
  const { dir, queue, run, errors } = await setUp(t);
  const folder = join(dir, 'locked');
  mkdirSync(folder);
  await queue.add({ key: 'fall/a.jpg', localPath: join(folder, 'a.jpg') });
  chmodSync(folder, 0);

  await run().finally(() => chmodSync(folder, 0o700));

  assert.equal(process.exitCode, 1);
  assert.match(errors(), /fall\/a\.jpg: .*EACCES/);
  assert.equal(queue.load().length, 1);
});

test('a damaged queue does not hide the failed uploads', (t) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});

  reportPending({
    failures: [{ item: { key: 'a/two.jpg' }, error: new Error('socket hang up') }],
    queue: { load: () => { throw new Error('the queue is damaged'); } },
  });

  assert.equal(process.exitCode, 1);
  const printed = error.mock.calls.map(call => call.arguments[0]).join('\n');
  assert.match(printed, /a\/two\.jpg: socket hang up[\s\S]*the queue is damaged/);
  process.exitCode = before;
});
