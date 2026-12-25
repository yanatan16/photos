import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { CopyObjectCommand } from '@aws-sdk/client-s3';
import { mv, rm } from './s3.js';
import { createFileLock } from './fileLock.js';
import { createJsonStore } from './jsonStore.js';
import { createFakeS3 } from './testing/fakeS3.js';
import { noLock, tempDir } from './testing/tempDir.js';

const OBJECTS = {
  'a/1.jpg': 'one',
  'a/.web/2 1+2.jpg': 'two',
  'b/3.jpg': 'three',
  'favorites.json': '["a/1.jpg","b/3.jpg"]',
};

const QUEUE = [{ localPath: '/photos/1.jpg', key: 'a/1.jpg' }];

const fakeQueue = () => {
  let entries = QUEUE;
  return { load: () => entries, update: async (change) => { entries = change(entries); return entries; } };
};

// Nothing here may reach the real queue, stores, record, locks or CDN, so each is
// always passed.
const setup = (t, options = {}) => {
  const print = {
    log: t.mock.method(console, 'log', () => {}),
    warn: t.mock.method(console, 'warn', () => {}),
    error: t.mock.method(console, 'error', () => {}),
  };
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });

  const s3 = createFakeS3(OBJECTS);
  const store = (key, fallback) =>
    createJsonStore(key, fallback, { client: s3.client, bucketName: 'bucket', lock: noLock });
  const cleared = [];
  const dir = tempDir(t);
  const recordPath = join(dir, 'rename.json');
  const lockPath = join(dir, 'action.lock');
  const originalsLockPath = join(dir, 'originals.lock');
  const injected = {
    clear: async (keys) => { cleared.push(...keys); },
    queue: fakeQueue(),
    stores: {
      favorites: store('favorites.json', []),
      covers: store('album-covers.json', {}),
      lensOverrides: store('lens-overrides.json', {}),
      exif: store('exif-cache.json', {}),
    },
    recordPath,
    lock: createFileLock({ path: lockPath, timeoutMs: 0 }),
    originalsLock: createFileLock({ path: originalsLockPath, timeoutMs: 0 }),
    ...options,
  };
  return {
    s3,
    cleared,
    recordPath,
    lockPath,
    originalsLockPath,
    queue: injected.queue,
    mv: (...args) => mv(s3.client, 'bucket', args, injected),
    rm: (...args) => rm(s3.client, 'bucket', args, injected),
    keys: () => [...s3.objects.keys()].filter(key => key.includes('/')).sort(),
    favorites: () => JSON.parse(s3.objects.get('favorites.json').toString()),
    printed: (kind) => print[kind].mock.calls.map(call => call.arguments[0]).join('\n'),
  };
};

const damagedQueue = { load: () => { throw new Error('/x/.pending-originals.json is damaged'); } };
damagedQueue.update = async () => damagedQueue.load();

const hangUp = new Error('socket hang up');

test('mv refuses a reserved destination before any request', async () => {
  const client = { send: async () => assert.fail('no request expected') };
  await assert.rejects(mv(client, 'bucket', ['old-album', 'client']), /reserved/);
});

// ── whole albums ──────────────────────────────────────────────────────────────

test('mv renames an album with everything kept under its name', async (t) => {
  const s3 = setup(t);

  await s3.mv('a', 'c');

  assert.deepEqual(s3.keys(), ['b/3.jpg', 'c/.web/2 1+2.jpg', 'c/1.jpg']);
  assert.deepEqual(s3.favorites(), ['c/1.jpg', 'b/3.jpg']);
  assert.deepEqual(s3.queue.load(), [{ localPath: '/photos/1.jpg', key: 'c/1.jpg' }]);
  assert.deepEqual(s3.cleared, ['a/*', 'c/*']);
  assert.equal(s3.printed('warn'), '');
});

test('mv takes a new album name that is not in the usual form', async (t) => {
  const s3 = setup(t);
  await s3.mv('a', 'My_Album.2');
  assert.equal(s3.s3.objects.has('My_Album.2/1.jpg'), true);
});

test('mv refuses to merge an album into another', async (t) => {
  const s3 = setup(t);
  await assert.rejects(s3.mv('a', 'b'), /already an album named "b"/);
  await assert.rejects(s3.mv(), /Usage.*cannot be merged/);
  assert.deepEqual(s3.keys(), ['a/.web/2 1+2.jpg', 'a/1.jpg', 'b/3.jpg']);
});

test('mv finishes a rename whose photos had all moved', async (t) => {
  const s3 = setup(t);
  s3.s3.failOn('PutObjectCommand', 'favorites.json', hangUp);
  await s3.s3.client.send(new CopyObjectCommand({ Bucket: 'bucket', CopySource: 'bucket/a/1.jpg', Key: 'c/1.jpg' }));
  for (const key of ['a/1.jpg', 'a/.web/2 1+2.jpg']) s3.s3.objects.delete(key);
  writeFileSync(s3.recordPath, '{"from":"a","to":"c"}');

  await assert.rejects(s3.mv('a', 'c'), /socket hang up.*again/s);
  s3.s3.failOn('PutObjectCommand', 'favorites.json', null);
  await s3.mv('a', 'c');

  assert.deepEqual(s3.favorites(), ['c/1.jpg', 'b/3.jpg']);
});

test('rm removes an album with everything kept under its name', async (t) => {
  const s3 = setup(t);

  await s3.rm('a');

  assert.deepEqual(s3.keys(), ['b/3.jpg']);
  assert.deepEqual(s3.favorites(), ['b/3.jpg']);
  assert.deepEqual(s3.queue.load(), []);
  assert.deepEqual(s3.cleared, ['a/*']);
});

test('mv and rm of an album are refused while another is being changed', async (t) => {
  const s3 = setup(t);
  // This process is alive, so its lock counts as held.
  writeFileSync(s3.lockPath, String(process.pid));
  const before = s3.keys();
  await assert.rejects(s3.mv('a', 'c'), /Another album is being renamed or deleted/);
  await assert.rejects(s3.rm('a'), /Another album is being renamed or deleted/);
  assert.deepEqual(s3.keys(), before);
});

test('rm finishes a delete whose photos were all gone', async (t) => {
  const s3 = setup(t);
  s3.s3.failOn('PutObjectCommand', 'favorites.json', hangUp);
  await assert.rejects(s3.rm('a'), /socket hang up.*again/s);
  assert.deepEqual(s3.keys(), ['b/3.jpg']);

  s3.s3.failOn('PutObjectCommand', 'favorites.json', null);
  await s3.rm('a');

  assert.deepEqual(s3.favorites(), ['b/3.jpg']);
});

test('a damaged queue stops the mv or rm of an album', async (t) => {
  const s3 = setup(t, { queue: damagedQueue });
  const before = s3.keys();
  await assert.rejects(s3.mv('a', 'c'), /pending-originals\.json is damaged/);
  await assert.rejects(s3.rm('a'), /pending-originals\.json is damaged/);
  assert.deepEqual(s3.keys(), before);
});

test('a CDN failure is a warning that fails the command', async (t) => {
  const clear = async () => { throw Object.assign(new Error('throttled'), { paths: ['/a/*'] }); };
  for (const action of [s3 => s3.mv('a', 'c'), s3 => s3.rm('a'), s3 => s3.mv('a/1.jpg', 'a/9.jpg'), s3 => s3.rm('a/1.jpg')]) {
    process.exitCode = 0;
    const s3 = setup(t, { clear });
    await action(s3);
    assert.match(s3.printed('warn'), /CDN cache was not cleared: throttled/);
    assert.equal(process.exitCode, 1);
    t.mock.restoreAll();
  }
});

// ── single files ──────────────────────────────────────────────────────────────

test('mv moves one file and clears its old and new keys', async (t) => {
  const s3 = setup(t);
  await s3.mv('a/.web/2 1+2.jpg', 'b/.web/2 1+2.jpg');
  assert.deepEqual(s3.keys(), ['a/1.jpg', 'b/.web/2 1+2.jpg', 'b/3.jpg']);
  assert.deepEqual(s3.cleared, ['a/.web/2 1+2.jpg', 'b/.web/2 1+2.jpg']);
});

test('mv and rm of one file refuse an album that is half renamed', async (t) => {
  const s3 = setup(t);
  writeFileSync(s3.recordPath, '{"from":"a","to":"c"}');
  const before = s3.keys();

  await assert.rejects(s3.mv('a/1.jpg', 'b/1.jpg'), /"a" to "c".*Finish/s);
  await assert.rejects(s3.mv('b/3.jpg', 'c/3.jpg'), /"a" to "c".*Finish/s);
  await assert.rejects(s3.rm('a/1.jpg'), /"a" to "c".*Finish/s);
  await assert.rejects(s3.rm('a/.web'), /"a" to "c".*Finish/s);
  assert.deepEqual(s3.keys(), before);

  await s3.rm('b/3.jpg');
  assert.deepEqual(s3.keys(), before.filter(key => key !== 'b/3.jpg'));
});

test('mv says that a folder inside an album cannot be moved', async (t) => {
  const s3 = setup(t);
  await assert.rejects(s3.mv('a/.web', 'c'), /"a\/\.web" is a folder inside an album/);
});

test('rm removes a damaged root file', async (t) => {
  const s3 = setup(t);
  s3.s3.objects.set('exif-cache.json', Buffer.from('{ half'));
  await s3.rm('exif-cache.json');
  assert.equal(s3.s3.objects.has('exif-cache.json'), false);
  assert.deepEqual(s3.cleared, ['exif-cache.json']);
});

test('rm removes a root file though the queue is damaged', async (t) => {
  const s3 = setup(t, { queue: damagedQueue });
  s3.s3.objects.set('stray.txt', Buffer.from('stray'));
  await s3.rm('stray.txt');
  assert.equal(s3.s3.objects.has('stray.txt'), false);
  assert.match(s3.printed('warn'), /pending-originals\.json is damaged/);
});

test('rm removes one file, and warns if its original is waiting', async (t) => {
  const s3 = setup(t);
  await s3.rm('a/1.jpg');
  assert.deepEqual(s3.keys(), ['a/.web/2 1+2.jpg', 'b/3.jpg']);
  assert.deepEqual(s3.cleared, ['a/1.jpg']);
  assert.match(s3.printed('warn'), /1 pending original.*"a\/1\.jpg".*rm/);
});

const STALE_LIST = /live album list may be out of date[\s\S]*npm run publish/;

test('a photo copied but not removed counts as partway', async (t) => {
  const s3 = setup(t);
  s3.s3.failOn('DeleteObjectCommand', 'a/1.jpg', hangUp);

  await assert.rejects(s3.mv('a/1.jpg', 'c/1.jpg'), /socket hang up/);

  assert.match(s3.printed('error'), STALE_LIST);
  assert.deepEqual(s3.cleared, ['a/1.jpg', 'c/1.jpg']);
});

test('says nothing about the live list when nothing changed', async (t) => {
  const s3 = setup(t);
  s3.s3.failOn('CopyObjectCommand', 'c/1.jpg', hangUp);
  s3.s3.failOn('DeleteObjectCommand', 'a/1.jpg', hangUp);

  await assert.rejects(s3.mv('a/1.jpg', 'c/1.jpg'), /socket hang up/);
  await assert.rejects(s3.rm('a/1.jpg'), /socket hang up/);

  assert.equal(s3.printed('error'), '');
});

// The bucket has changed by then, so the command must go on to publish.
test('a damaged queue is reported without failing the finished mv or rm of a file', async (t) => {
  const s3 = setup(t, { queue: damagedQueue });

  await s3.mv('a/1.jpg', 'c/1.jpg');
  await s3.rm('c/1.jpg');

  assert.equal(s3.printed('warn').match(/pending-originals\.json is damaged/g).length, 2);
  assert.equal(process.exitCode, 1);
});

test('an album is not moved or removed while originals are being uploaded', async (t) => {
  const s3 = setup(t);
  writeFileSync(s3.originalsLockPath, String(process.pid));

  await assert.rejects(s3.mv('a', 'c'), /originals are being uploaded/);
  await assert.rejects(s3.rm('a'), /originals are being uploaded/);
});
