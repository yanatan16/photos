import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  assertNoUnfinishedRename, assertNotRenaming, deleteAlbum, hasAlbumReferences, renameAlbum,
} from './albumActions.js';
import { createFileLock } from './fileLock.js';
import { createJsonStore } from './jsonStore.js';
import { createPendingQueue } from './pendingOriginals.js';
import { createFakeS3 } from './testing/fakeS3.js';
import { noLock, tempDir } from './testing/tempDir.js';

// ── setup ─────────────────────────────────────────────────────────────────────

// Body text says which photo it is, so that a mix-up shows.
const FALL = {
  'fall/DSC 1+2.jpg': 'original 1',
  'fall/.thumbnails/DSC 1+2.jpg': 'thumbnail 1',
  'fall/.web/DSC 1+2.jpg': 'web 1',
  'fall/.thumbnails/b.jpg': 'thumbnail b',
  'fall/.web/b.jpg': 'web b',
};
const FALL_2 = { 'fall-2/.web/b.jpg': 'another b' };

const METADATA = {
  'favorites.json': ['fall/b.jpg', 'fall-2/b.jpg', 'fall/DSC 1+2.jpg'],
  'album-covers.json': { fall: 'b.jpg', 'fall-2': 'b.jpg' },
  'lens-overrides.json': { 'fall/b.jpg': '35mm', 'fall-2/b.jpg': '50mm' },
  'exif-cache.json': { 'fall/DSC 1+2.jpg': { iso: 'ISO 100' }, 'fall/b.jpg': {}, 'fall-2/b.jpg': {} },
};

// Uploaded in parts, as a full-size original is, so its copy's ETag differs.
const MULTIPART = 'fall/DSC 1+2.jpg';

const QUEUE = [
  { localPath: '/photos/b.jpg', key: 'fall/b.jpg' },
  { localPath: '/photos/other.jpg', key: 'fall-2/b.jpg' },
];

const FALL_KEYS = Object.keys(FALL);
const renamed = (key) => key.replace('fall/', 'autumn/');
const under = (objects, slug) => [...objects.keys()].filter(key => key.startsWith(`${slug}/`)).sort();

const setup = (t, { objects = {}, metadata = {}, entries = QUEUE } = {}) => {
  const dir = tempDir(t);
  const stored = Object.entries({ ...METADATA, ...metadata }).map(([key, value]) => [key, JSON.stringify(value)]);
  const s3 = createFakeS3({ ...FALL, ...FALL_2, ...objects, ...Object.fromEntries(stored) });
  s3.markMultipart(MULTIPART);

  const queuePath = join(dir, 'pending.json');
  writeFileSync(queuePath, JSON.stringify(entries));
  const queue = createPendingQueue({ path: queuePath });
  const recordPath = join(dir, 'rename.json');

  const cleared = [];
  // Called before each command, and after it with `done` set. It may throw.
  const hooks = { on: () => {} };
  const client = {
    send: async (command) => {
      const call = { name: command.constructor.name, key: command.input.Key };
      await hooks.on(call);
      const result = await s3.client.send(command);
      await hooks.on({ ...call, done: true });
      return result;
    },
  };
  const lockPath = join(dir, 'action.lock');
  const originalsLockPath = join(dir, 'originals.lock');
  // What goes through a client, so that each of two actions can have its own.
  const through = (sender) => {
    const store = (key, fallback) =>
      createJsonStore(key, fallback, { client: sender, bucketName: 'bucket', lock: noLock });
    return {
      client: sender,
      stores: {
        favorites: store('favorites.json', []),
        covers: store('album-covers.json', {}),
        lensOverrides: store('lens-overrides.json', {}),
        exif: store('exif-cache.json', {}),
      },
    };
  };
  const shared = {
    ...through(client),
    bucketName: 'bucket',
    queue,
    recordPath,
    lock: createFileLock({ path: lockPath, timeoutMs: 0 }),
    originalsLock: createFileLock({ path: originalsLockPath, timeoutMs: 0 }),
    clear: async (keys) => { cleared.push(...keys); },
  };

  return {
    s3,
    hooks,
    queue,
    queuePath,
    recordPath,
    lockPath,
    originalsLockPath,
    cleared,
    shared,
    through,
    // Options for an action whose every request takes this long.
    slowedBy: (ms) => through({ send: async (command) => { await delay(ms); return client.send(command); } }),
    json: (key) => JSON.parse(s3.objects.get(key).toString()),
    put: (key, value) => s3.objects.set(key, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))),
    snapshot: () => Object.fromEntries([...s3.objects].map(([key, body]) => [key, body.toString()])),
    rename: (options) => renameAlbum({ ...shared, from: 'fall', to: 'autumn', ...options }),
    remove: (options) => deleteAlbum({ ...shared, slug: 'fall', ...options }),
  };
};

const assertRenamed = ({ s3, json, queue, recordPath }) => {
  assert.deepEqual(under(s3.objects, 'fall'), []);
  assert.deepEqual(under(s3.objects, 'autumn'), FALL_KEYS.map(renamed).sort());
  for (const [key, body] of Object.entries(FALL)) assert.equal(s3.objects.get(renamed(key)).toString(), body);
  assert.deepEqual(json('favorites.json'), ['autumn/b.jpg', 'fall-2/b.jpg', 'autumn/DSC 1+2.jpg']);
  assert.deepEqual(json('album-covers.json'), { autumn: 'b.jpg', 'fall-2': 'b.jpg' });
  assert.deepEqual(json('lens-overrides.json'), { 'autumn/b.jpg': '35mm', 'fall-2/b.jpg': '50mm' });
  assert.deepEqual(json('exif-cache.json'), {
    'autumn/DSC 1+2.jpg': { iso: 'ISO 100' }, 'autumn/b.jpg': {}, 'fall-2/b.jpg': {},
  });
  assert.deepEqual(queue.load(), [{ localPath: '/photos/b.jpg', key: 'autumn/b.jpg' }, QUEUE[1]]);
  assert.equal(existsSync(recordPath), false);
};

// The ways the nth request can go wrong. Each returns a hook.
const FAILURES = {
  'is refused': (n) => {
    let count = 0;
    return ({ done }) => { if (!done && (count += 1) === n) throw new Error('socket hang up'); };
  },
  'is done but its answer is lost': (n) => {
    let count = 0;
    return ({ done }) => { if (done && (count += 1) === n) throw new Error('socket hang up'); };
  },
  'is the first of many refused': (n) => {
    let count = 0;
    return ({ done }) => { if (!done && (count += 1) >= n) throw new Error('socket hang up'); };
  },
};

// Runs `action` with a failure at each request in turn, until none is reached.
const failAtEach = async (t, action, check) => {
  for (const [kind, failure] of Object.entries(FAILURES)) {
    let failed = true;
    let n = 0;
    while (failed) {
      n += 1;
      const album = setup(t);
      album.hooks.on = failure(n);
      failed = await action(album).then(() => false, () => true);
      album.hooks.on = () => {};
      await check(album, `request ${n} ${kind}`);
    }
    assert.ok(n > 10, `only ${n} requests were made to fail`);
  }
};

// ── rename ────────────────────────────────────────────────────────────────────

test('rename carries favorites, cover, lens fixes, EXIF and waiting originals', async (t) => {
  const album = setup(t);

  assert.deepEqual(await album.rename(), { cdnError: undefined });

  assertRenamed(album);
  assert.deepEqual(album.cleared, ['fall/*', 'autumn/*']);
});

test('rename handles spaces in file names', async (t) => {
  const { s3, rename } = setup(t);
  await rename();
  assert.equal(s3.objects.get('autumn/DSC 1+2.jpg').toString(), 'original 1');
});

test('rename leaves an album whose name starts the same alone', async (t) => {
  const { s3, rename } = setup(t);
  await rename();
  assert.deepEqual(under(s3.objects, 'fall-2'), Object.keys(FALL_2));
});

test('a rename that fails on any copy or delete finishes when run again', async (t) => {
  await failAtEach(t, album => album.rename(), async (album, context) => {
    for (const [key, body] of Object.entries(FALL)) {
      const copies = [key, renamed(key)].map(name => album.s3.objects.get(name)?.toString());
      assert.ok(copies.includes(body), `${key} is gone when ${context}`);
    }
    // A photo with only its new name must already have its details there.
    if (under(album.s3.objects, 'fall').length < FALL_KEYS.length) {
      assert.ok(album.json('favorites.json').includes('autumn/b.jpg'), `favorites are behind when ${context}`);
      assert.equal(album.json('album-covers.json').autumn, 'b.jpg', `the cover is behind when ${context}`);
      assert.equal(album.json('lens-overrides.json')['autumn/b.jpg'], '35mm', `lens fixes are behind when ${context}`);
      assert.ok('autumn/b.jpg' in album.json('exif-cache.json'), `EXIF is behind when ${context}`);
      assert.equal(album.queue.load()[0].key, 'autumn/b.jpg', `the queue is behind when ${context}`);
    }
    // Finished already if the failure came after the last request.
    if (under(album.s3.objects, 'fall').length > 0 || existsSync(album.recordPath)) await album.rename();
    assertRenamed(album);
  });
});

const refuses = async (album, options, message) => {
  const before = album.snapshot();
  const queued = readFileSync(album.queuePath, 'utf8');
  await assert.rejects(album.rename(options), message);
  assert.deepEqual(album.snapshot(), before);
  assert.equal(readFileSync(album.queuePath, 'utf8'), queued);
};

test('rename refuses a target that holds other photos', async (t) => {
  const album = setup(t, { objects: { 'autumn/z.jpg': 'z' } });
  await refuses(album, {}, /already.*autumn/);
  assert.equal(existsSync(album.recordPath), false);
});

test('rename refuses a target that only waiting originals are for', async (t) => {
  const album = setup(t, { entries: [...QUEUE, { localPath: '/photos/z.jpg', key: 'autumn/z.jpg' }] });
  await refuses(album, {}, /waiting.*autumn/);
});

test('rename refuses a bad name, and an album that is not there', async (t) => {
  const album = setup(t);
  await refuses(album, { to: 'fall' }, /already/);
  await refuses(album, { to: '' }, /letter or number/);
  await refuses(album, { to: 'client' }, /reserved/);
  await refuses(album, { to: 'FALL-2' }, /already.*fall-2/);
  await refuses(album, { to: 'x/y' }, /"\/"/);
  await refuses(album, { from: 'fall/.web' }, /"\/"/);
  await refuses(album, { from: 'winter' }, /no album.*winter/);
  assert.equal(existsSync(album.recordPath), false);
});

test('rename can change only the case of a name', async (t) => {
  const { s3, rename } = setup(t);
  await rename({ to: 'Fall' });
  assert.deepEqual(under(s3.objects, 'fall'), []);
  assert.equal(under(s3.objects, 'Fall').length, FALL_KEYS.length);
});

test('a damaged queue stops a rename and a delete before anything changes', async (t) => {
  const album = setup(t);
  writeFileSync(album.queuePath, '{ half');
  await refuses(album, {}, /pending\.json is damaged/);

  const before = album.snapshot();
  await assert.rejects(album.remove(), /pending\.json is damaged/);
  assert.deepEqual(album.snapshot(), before);
});

const upload = ({ s3 }, key, body) =>
  s3.client.send(new PutObjectCommand({ Bucket: 'bucket', Key: key, Body: body }));

const interrupt = async (album, name, key) => {
  album.s3.failOn(name, key, new Error('socket hang up'));
  await assert.rejects(album.rename(), /"fall" to "autumn".*socket hang up.*again/s);
  album.s3.failOn(name, key, null);
};

test('an unfinished rename holds up other renames, and a delete of either album', async (t) => {
  const album = setup(t);
  await interrupt(album, 'CopyObjectCommand', 'autumn/.web/b.jpg');

  await refuses(album, { from: 'fall-2', to: 'winter' }, /"fall" to "autumn".*Finish/s);
  await refuses(album, { from: 'autumn', to: 'fall' }, /"fall" to "autumn".*Finish/s);
  const before = album.snapshot();
  for (const slug of ['fall', 'autumn', 'fall/.web']) {
    await assert.rejects(album.remove({ slug }), /"fall" to "autumn".*Finish/s);
  }
  assert.deepEqual(album.snapshot(), before);

  await album.remove({ slug: 'fall-2' });
  await album.rename();
  assert.deepEqual(under(album.s3.objects, 'fall'), []);
});

test('assertNotRenaming refuses changes to either album of an unfinished rename', async (t) => {
  const album = setup(t);
  const check = (slugOrKey) => () => assertNotRenaming(slugOrKey, { recordPath: album.recordPath });
  check('fall')();
  await interrupt(album, 'CopyObjectCommand', 'autumn/.web/b.jpg');

  for (const key of ['fall', 'fall/b.jpg', 'autumn', 'autumn/.web/b.jpg']) {
    assert.throws(check(key), /"fall" to "autumn".*Finish/s);
  }
  check('fall-2/b.jpg')();
  assert.throws(() => assertNoUnfinishedRename({ recordPath: album.recordPath }), /"fall" to "autumn".*Finish/s);

  await album.rename();
  check('fall')();
  assertNoUnfinishedRename({ recordPath: album.recordPath });
});

test('a rename started at the same moment as another says so', async (t) => {
  const album = setup(t);
  // After the check for a record, and before this rename saves its own.
  album.hooks.on = once('GetObjectCommand', 'exif-cache.json', () => {
    writeFileSync(album.recordPath, '{"from":"fall-2","to":"winter"}');
  });
  await assert.rejects(album.rename(), /"fall-2" to "winter".*Finish/s);
  assert.deepEqual(under(album.s3.objects, 'autumn'), []);
  assert.equal(readFileSync(album.recordPath, 'utf8'), '{"from":"fall-2","to":"winter"}');
});

test('a damaged rename record is reported, not ignored', async (t) => {
  const album = setup(t);
  writeFileSync(album.recordPath, '{ half');
  await refuses(album, {}, /rename\.json is damaged/);
});

test('a resumed rename keeps what is newer under the new name', async (t) => {
  const album = setup(t);
  await interrupt(album, 'DeleteObjectCommand', 'fall/.web/b.jpg');

  album.put('album-covers.json', { ...album.json('album-covers.json'), autumn: 'DSC 1+2.jpg' });
  album.put('lens-overrides.json', { ...album.json('lens-overrides.json'), 'autumn/b.jpg': '40mm' });
  album.put('favorites.json', [...album.json('favorites.json'), 'autumn/new.jpg']);
  await album.queue.add({ localPath: '/photos/newer.jpg', key: 'autumn/b.jpg' });

  await album.rename();

  assert.deepEqual(album.json('album-covers.json'), { autumn: 'DSC 1+2.jpg', 'fall-2': 'b.jpg' });
  assert.equal(album.json('lens-overrides.json')['autumn/b.jpg'], '40mm');
  assert.deepEqual(album.json('favorites.json'),
    ['autumn/b.jpg', 'fall-2/b.jpg', 'autumn/DSC 1+2.jpg', 'autumn/new.jpg']);
  assert.deepEqual(album.queue.load().filter(({ key }) => key === 'autumn/b.jpg'),
    [{ localPath: '/photos/newer.jpg', key: 'autumn/b.jpg' }]);
});

// Being newer does not make it the copy: the original may never have been copied.
for (const [kind, body] of [['of another size', 'a different photo'], ['of the same size', 'WEB B']]) {
  test(`a resumed rename stops at a different photo ${kind} under the new name`, async (t) => {
    const album = setup(t);
    await interrupt(album, 'CopyObjectCommand', 'autumn/.web/b.jpg');
    await delay(5);
    await upload(album, 'autumn/.web/b.jpg', body);
    const before = album.snapshot();

    await assert.rejects(album.rename(), /"fall\/\.web\/b\.jpg" and "autumn\/\.web\/b\.jpg" differ/);
    assert.deepEqual(album.snapshot(), before);

    // Once the other photo is out of the way, the rename can finish.
    album.s3.objects.delete('autumn/.web/b.jpg');
    await album.rename();
    assertRenamed(album);
  });
}

test('a resumed rename does not take one multipart photo for another', async (t) => {
  const album = setup(t);
  await interrupt(album, 'CopyObjectCommand', renamed(MULTIPART));
  await upload(album, renamed(MULTIPART), 'ORIGINAL 1');
  album.s3.markMultipart(renamed(MULTIPART));
  const before = album.snapshot();

  await assert.rejects(album.rename(), /differ/);
  assert.deepEqual(album.snapshot(), before);
});

test('details left behind by deleted photos do not replace the real ones', async (t) => {
  const album = setup(t, {
    metadata: {
      'album-covers.json': { ...METADATA['album-covers.json'], autumn: 'gone.jpg' },
      'exif-cache.json': { ...METADATA['exif-cache.json'], 'autumn/DSC 1+2.jpg': { iso: 'ISO 6400' } },
    },
  });
  await album.rename();
  assertRenamed(album);
});

// Runs `change` once, just before the first such command on that object.
const once = (name, key, change) => {
  let ran = false;
  return async (call) => {
    if (ran || call.done || call.name !== name || call.key !== key) return;
    ran = true;
    await change();
  };
};

test('a photo added or replaced under the old name during a rename is moved too', async (t) => {
  const album = setup(t);
  // The covers are first written after the copies and before the second listing.
  album.hooks.on = once('PutObjectCommand', 'album-covers.json', async () => {
    await delay(5);
    await upload(album, 'fall/new.jpg', 'new');
    await upload(album, 'fall/.web/b.jpg', 'replaced');
    await album.queue.add({ localPath: '/photos/new.jpg', key: 'fall/new.jpg' });
  });

  await album.rename();

  assert.deepEqual(under(album.s3.objects, 'fall'), []);
  assert.equal(album.s3.objects.get('autumn/new.jpg').toString(), 'new');
  assert.equal(album.s3.objects.get('autumn/.web/b.jpg').toString(), 'replaced');
  assert.deepEqual(album.queue.load().at(-1), { localPath: '/photos/new.jpg', key: 'autumn/new.jpg' });
});

test('details saved under the old name late in a rename are moved too', async (t) => {
  const album = setup(t);
  // An upload saves its EXIF last, after the first pass has carried the rest.
  album.hooks.on = once('DeleteObjectCommand', 'fall/.web/b.jpg', () => {
    album.put('exif-cache.json', { ...album.json('exif-cache.json'), 'fall/b.jpg': { iso: 'ISO 200' }, 'fall/new.jpg': {} });
  });

  await album.rename();

  assert.deepEqual(album.json('exif-cache.json'), {
    'fall-2/b.jpg': {}, 'autumn/DSC 1+2.jpg': { iso: 'ISO 100' }, 'autumn/b.jpg': { iso: 'ISO 200' }, 'autumn/new.jpg': {},
  });
});

test('a CDN failure is returned, not thrown or printed', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const exitCode = process.exitCode;
  const cdnError = new Error('throttled');
  const clear = async () => { throw cdnError; };

  const album = setup(t);
  assert.deepEqual(await album.rename({ clear }), { cdnError });
  assertRenamed(album);
  assert.deepEqual(await setup(t).remove({ clear }), { cdnError });

  assert.equal(warn.mock.calls.length, 0);
  assert.equal(process.exitCode, exitCode);
});

// ── one at a time ─────────────────────────────────────────────────────────────

const BUSY = /Another album is being renamed or deleted/;

// The slower one used to pass its checks, then erase as left over the details
// that the faster one had just carried.
test('two identical renames started together keep all metadata', async (t) => {
  const album = setup(t);

  const results = await Promise.allSettled([
    album.rename(album.slowedBy(5)),
    album.rename(album.slowedBy(20)),
  ]);

  assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected']);
  assert.match(results[1].reason.message, BUSY);
  assertRenamed(album);
  assert.equal(existsSync(album.lockPath), false);
});

test('a delete started during a rename is refused and changes nothing', async (t) => {
  const album = setup(t);
  let refused;
  let requests = 0;
  album.hooks.on = once('CopyObjectCommand', 'autumn/.web/b.jpg', async () => {
    // Not one of the two albums, so that only the lock can refuse it. The rename
    // is still copying, so what the delete did is judged by its own requests.
    refused = await album.remove({
      slug: 'fall-2',
      ...album.through({ send: async () => { requests += 1; return {}; } }),
    }).then(() => null, error => error);
    assert.deepEqual(album.queue.load(), QUEUE);
  });

  await album.rename();

  assert.match(refused.message, BUSY);
  assert.equal(requests, 0);
  assertRenamed(album);
});

test('the lock is released after a failure, so the rename can be finished', async (t) => {
  const album = setup(t);
  await interrupt(album, 'CopyObjectCommand', 'autumn/.web/b.jpg');
  assert.equal(existsSync(album.lockPath), false);
  await album.rename();
  assertRenamed(album);
});

test('the lock of a program that died is taken over, and its rename finished', async (t) => {
  const album = setup(t);
  await interrupt(album, 'CopyObjectCommand', 'autumn/.web/b.jpg');
  // Larger than any process ID.
  writeFileSync(album.lockPath, '99999999');
  await album.rename();
  assertRenamed(album);
});

// ── delete ────────────────────────────────────────────────────────────────────

const assertDeleted = ({ s3, json, queue }) => {
  assert.deepEqual(under(s3.objects, 'fall'), []);
  assert.deepEqual(under(s3.objects, 'fall-2'), Object.keys(FALL_2));
  assert.deepEqual(json('favorites.json'), ['fall-2/b.jpg']);
  assert.deepEqual(json('album-covers.json'), { 'fall-2': 'b.jpg' });
  assert.deepEqual(json('lens-overrides.json'), { 'fall-2/b.jpg': '50mm' });
  assert.deepEqual(json('exif-cache.json'), { 'fall-2/b.jpg': {} });
  assert.deepEqual(queue.load(), [QUEUE[1]]);
};

test('delete removes objects, all metadata and waiting originals', async (t) => {
  const album = setup(t);
  assert.deepEqual(await album.remove(), { cdnError: undefined });
  assertDeleted(album);
  assert.deepEqual(album.cleared, ['fall/*']);
});

test('delete leaves other albums untouched', async (t) => {
  const { s3, remove } = setup(t);
  await remove();
  assert.equal(s3.objects.get('fall-2/.web/b.jpg').toString(), 'another b');
});

test('delete can be run again after a failure', async (t) => {
  await failAtEach(t, album => album.remove(), async (album) => {
    await album.remove();
    assertDeleted(album);
  });
});

test('delete changes nothing when S3 cannot be listed', async (t) => {
  const album = setup(t);
  const before = album.snapshot();
  album.hooks.on = ({ name }) => { if (name === 'ListObjectsV2Command') throw new Error('sign-in expired'); };
  await assert.rejects(album.remove(), /sign-in expired/);
  assert.deepEqual(album.queue.load(), QUEUE);
  assert.deepEqual(album.snapshot(), before);
});

test('delete also removes a photo added while it runs', async (t) => {
  const album = setup(t);
  album.hooks.on = once('DeleteObjectCommand', 'fall/.web/b.jpg', async () => {
    await upload(album, 'fall/.web/new.jpg', 'new');
    await album.queue.add({ localPath: '/photos/new.jpg', key: 'fall/new.jpg' });
  });
  await album.remove();
  assertDeleted(album);
});

test('a delete that stops partway still clears the CDN and says to run it again', async (t) => {
  const album = setup(t);
  album.s3.failOn('DeleteObjectCommand', 'fall/.web/b.jpg', new Error('socket hang up'));
  await assert.rejects(album.remove(), /"fall".*socket hang up.*again/s);
  assert.deepEqual(album.cleared, ['fall/*']);
});

test('hasAlbumReferences finds what an unfinished delete left', async (t) => {
  const { shared, s3, remove } = setup(t);
  for (const key of FALL_KEYS) s3.objects.delete(key);

  assert.equal(await hasAlbumReferences({ ...shared, slug: 'fall' }), true);
  await remove();
  assert.equal(await hasAlbumReferences({ ...shared, slug: 'fall' }), false);
});

// ── a caller with references of its own ───────────────────────────────────────

test('a rename is not finished until whenMoved has succeeded', async (t) => {
  const context = setup(t);

  await assert.rejects(
    context.rename({ whenMoved: () => { throw new Error('the disk is full'); } }),
    /stopped partway: the disk is full/,
  );
  assert.equal(existsSync(context.recordPath), true);

  let calls = 0;
  await context.rename({ whenMoved: () => { calls += 1; } });
  assert.equal(calls, 1);
  assertRenamed(context);
});

// ── originals being uploaded ──────────────────────────────────────────────────

test('nothing is renamed or deleted while originals are being uploaded', async (t) => {
  const context = setup(t);
  const before = context.snapshot();
  // This process is alive, so its lock counts as held.
  writeFileSync(context.originalsLockPath, String(process.pid));

  await assert.rejects(context.rename(), /originals are being uploaded.*nothing was changed/s);
  await assert.rejects(context.remove(), /originals are being uploaded.*nothing was changed/s);

  assert.deepEqual(context.snapshot(), before);
  assert.equal(existsSync(context.lockPath), false);

  unlinkSync(context.originalsLockPath);
  await context.rename();
  assert.equal(existsSync(context.originalsLockPath), false);
});

test('the originals lock is held for the whole of a rename, and taken before the album lock', async (t) => {
  const context = setup(t);
  const events = [];
  const recording = (name) => async () => { events.push(name); return () => { events.push(`${name} freed`); }; };

  await context.rename({
    originalsLock: recording('originals'), lock: recording('album'), whenMoved: () => { events.push('moved'); },
  });

  assert.deepEqual(events, ['originals', 'album', 'moved', 'album freed', 'originals freed']);
});
