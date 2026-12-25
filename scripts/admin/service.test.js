import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PassThrough, Readable } from 'stream';
import { setImmediate as nextTurn, setTimeout as delay } from 'timers/promises';
import sharp from 'sharp';
import { createService } from './service.js';
import { createStaging } from './staging.js';
import { createFileLock } from '../fileLock.js';
import { createPendingQueue } from '../pendingOriginals.js';
import { createFakeS3 } from '../testing/fakeS3.js';
import { noLock, tempDir } from '../testing/tempDir.js';

// ── fixtures ──────────────────────────────────────────────────────────────────

const jpeg = (background = '#468') =>
  sharp({ create: { width: 32, height: 24, channels: 3, background } }).jpeg().toBuffer();
const IMAGE = await jpeg();
const NEWER_IMAGE = await jpeg('#a42');

// One photo with everything, and one with no full-size original anywhere.
const FALL = {
  'fall/a.jpg': 'original a',
  'fall/.thumbnails/a.jpg': 'thumbnail a',
  'fall/.web/a.jpg': 'web a',
  'fall/.thumbnails/b.jpg': 'thumbnail b',
  'fall/.web/b.jpg': 'web b',
  'exif-cache.json': JSON.stringify({ 'fall/a.jpg': {}, 'fall/b.jpg': {} }),
};

const expired = () => new Error('Could not check the signed-in AWS account', {
  cause: Object.assign(new Error('The SSO session has expired'), { name: 'CredentialsProviderError' }),
});

// Everything that would reach AWS or the repo is replaced here, for every test.
const setUp = (t, { objects = FALL, entries = [], ...overrides } = {}) => {
  const root = tempDir(t);
  const paths = {
    queue: join(root, 'queue.json'),
    state: join(root, 'state.json'),
    staged: join(root, 'staged'),
    record: join(root, 'rename.json'),
    originalsLock: join(root, 'originals.lock'),
  };
  if (entries.length > 0) writeFileSync(paths.queue, JSON.stringify(entries));

  const s3 = createFakeS3(objects);
  const queue = createPendingQueue({ path: paths.queue });
  const cleared = [];
  const publishes = [];
  // Called before each command. It may throw, or wait.
  const hooks = { onSend: async () => {} };

  const client = {
    ...s3.client,
    send: async (command) => {
      await hooks.onSend(command.constructor.name, command.input.Key ?? command.input.Prefix ?? '');
      return s3.client.send(command);
    },
  };

  const deps = {
    createClient: () => client,
    bucketName: 'bucket',
    publicUrl: 'https://photos.invalid',
    queue,
    recordPath: paths.record,
    lockAlbums: createFileLock({ path: join(root, 'albums.lock'), timeoutMs: 0 }),
    lockEdits: noLock,
    lockOriginals: createFileLock({ path: paths.originalsLock, timeoutMs: 0 }),
    clear: async (keys) => { cleared.push(...keys); },
    publish: async () => { publishes.push(Date.now()); },
    retry: { attempts: 2, baseDelayMs: 1 },
    ...overrides,
  };

  // As after closing the admin and opening it again.
  const open = () => {
    const staging = createStaging({ dir: paths.staged, statePath: paths.state });
    return { staging, service: createService({ ...deps, staging }) };
  };
  const { staging, service } = open();

  const stage = (key, { body = IMAGE, replace } = {}) => {
    const [album, filename] = key.split('/');
    return service.stagePhoto({ album, filename, replace, stream: Readable.from([body]) });
  };

  const jobOf = async ({ jobId }, from = service) => (await from.status()).jobs.find(({ id }) => id === jobId);
  const finished = async (started, from = service) => {
    for (;;) {
      const job = await jobOf(started, from);
      if (job.state !== 'running') return job;
      await delay(2);
    }
  };
  const published = async () => {
    for (;;) {
      const { publish } = await service.status();
      if (publish.state !== 'running') return publish;
      await delay(1);
    }
  };

  return {
    root,
    paths,
    s3,
    queue,
    cleared,
    publishes,
    hooks,
    deps,
    open,
    staging,
    service,
    stage,
    jobOf,
    finished,
    published,
    json: (key) => JSON.parse(s3.objects.get(key).toString()),
    folders: () => (existsSync(paths.staged) ? readdirSync(paths.staged) : []),
    album: async (id) => (await service.state()).albums.find(album => album.id === id),
    // Stages the photos and uploads them.
    upload: async (keys, options) => {
      const ids = [];
      for (const key of keys) ids.push((await stage(key, options)).id);
      return finished(await service.startUpload({ album: keys[0].split('/')[0], ids }));
    },
  };
};

const refused = (status, code) => (error) => {
  assert.deepEqual([error.name, error.status, error.code], ['AdminError', status, code], error.message);
  return true;
};

// Holds back the first command that matches until it is let go.
const pause = (hooks, name, key) => {
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  let arrived;
  const reached = new Promise((resolve) => { arrived = resolve; });
  hooks.onSend = async (command, target) => {
    if (command !== name || target !== key) return;
    arrived();
    await released;
  };
  return { reached, release };
};

// ── set-up ────────────────────────────────────────────────────────────────────

test('createService refuses to fall back on anything real', (t) => {
  const { deps, staging } = setUp(t);

  assert.throws(() => createService(), /needs createClient/);
  for (const name of Object.keys({ ...deps, staging }).filter(key => key !== 'retry')) {
    assert.throws(() => createService({ ...deps, staging, [name]: undefined }), new RegExp(`needs ${name}\\.`));
  }
});

// ── what may be added ─────────────────────────────────────────────────────────

test('refuses unsupported files by name', async (t) => {
  const { stage, folders } = setUp(t);

  for (const name of ['a.cr3', 'a.HEIC', 'a.heic', 'a.tiff', 'a.xmp', 'jpg']) {
    await assert.rejects(stage(`fall/${name}`), (error) => refused(415)(error) && error.message.includes(name));
  }
  assert.deepEqual(folders(), []);
});

test('refuses file names with a slash, a leading dot or control characters', async (t) => {
  const { service, folders } = setUp(t);

  for (const filename of ['x/a.jpg', '../a.jpg', '.a.jpg', '.web', 'a\n.jpg', 'a\0.jpg', 'a\u0085.jpg', '', undefined, `${'a'.repeat(252)}.jpg`]) {
    await assert.rejects(service.stagePhoto({ album: 'fall', filename, stream: Readable.from([IMAGE]) }), refused(400));
  }
  for (const album of ['', '..', '.web', 'fall/x', undefined]) {
    await assert.rejects(service.stagePhoto({ album, filename: 'a.jpg', stream: Readable.from([IMAGE]) }), refused(400));
  }
  await assert.rejects(service.stagePhoto({ album: 'none', filename: 'a.jpg', stream: Readable.from([IMAGE]) }), refused(404));
  assert.deepEqual(folders(), []);
});

test('an existing file name needs replace', async (t) => {
  const { stage, staging, folders } = setUp(t, { entries: [{ key: 'fall/waiting.jpg', localPath: '/photos/waiting.jpg' }] });
  await stage('fall/staged.jpg');

  for (const name of ['a.jpg', 'waiting.jpg', 'staged.jpg']) {
    await assert.rejects(stage(`fall/${name}`), refused(409, 'exists'));
  }

  const { id } = await stage('fall/staged.jpg', { replace: true });
  assert.deepEqual(staging.uploads().map(upload => upload.id), [id]);
  // The older staged copy went, as nothing else needed it.
  assert.deepEqual(folders(), [id]);
});

test('an upload cancelled before copying starts is reported, not thrown at the program', async (t) => {
  const { service, hooks, folders } = setUp(t);
  const stream = new PassThrough();
  hooks.onSend = () => delay(5);

  const staged = service.stagePhoto({ album: 'fall', filename: 'c.jpg', stream });
  stream.destroy(new Error('aborted'));

  await assert.rejects(staged, { name: 'AdminError' });
  assert.deepEqual(folders(), []);
});

// ── state ─────────────────────────────────────────────────────────────────────

test('state describes albums, photos and what is waiting', async (t) => {
  const context = setUp(t, { objects: { ...FALL, 'favorites.json': '["fall/b.jpg"]', 'album-covers.json': '{"fall":"b.jpg"}' } });
  const localPath = join(context.root, 'c.jpg');
  writeFileSync(localPath, '12345');
  context.s3.objects.set('fall/.web/c.jpg', Buffer.from('web c'));
  await context.queue.add({ key: 'fall/c.jpg', localPath });
  const { id } = await context.stage('fall/d.jpg');

  const { albums: [fall], ...rest } = await context.service.state();

  const { photos, ...album } = fall;
  assert.deepEqual(album, {
    id: 'fall', name: 'Fall', year: null, count: 3, cover: 'https://photos.invalid/fall/.thumbnails/b.jpg',
    draft: false, waiting: 1, missingOriginals: 1,
  });
  const flags = Object.fromEntries(photos.map(({ key, favorite, isCover, waiting, hasOriginal }) =>
    [key, { favorite, isCover, waiting, hasOriginal }]));
  assert.deepEqual(flags, {
    'fall/a.jpg': { favorite: false, isCover: false, waiting: false, hasOriginal: true },
    'fall/b.jpg': { favorite: true, isCover: true, waiting: false, hasOriginal: false },
    'fall/c.jpg': { favorite: false, isCover: false, waiting: true, hasOriginal: false },
  });
  assert.equal(photos[0].web, 'https://photos.invalid/fall/.web/a.jpg');
  assert.deepEqual(rest, {
    originals: { count: 1, bytes: 5 },
    stagedBytes: IMAGE.length,
    interrupted: [{ id, key: 'fall/d.jpg' }],
    jobs: [],
    publish: { state: 'idle', message: null },
    unfinishedRename: null,
  });
});

test('status needs no AWS', async (t) => {
  const { service } = setUp(t, { createClient: () => { throw new Error('no AWS here'); } });

  assert.deepEqual(Object.keys(await service.status()).sort(),
    ['interrupted', 'jobs', 'originals', 'publish', 'stagedBytes', 'unfinishedRename']);
  assert.deepEqual(await service.previewName('2026 Fall in Zürich!'), { slug: '2026-fall-in-zurich', name: 'Fall In Zurich', year: '2026' });
});

// ── uploading ─────────────────────────────────────────────────────────────────

test('a draft appears in state, then becomes an album after its first upload', async (t) => {
  const { service, album, upload, staging, s3, open } = setUp(t);

  assert.deepEqual(await service.createAlbum('2026 Winter'), { slug: '2026-winter' });
  assert.deepEqual(await album('2026-winter'), {
    id: '2026-winter', name: 'Winter', year: '2026', count: 0, cover: null, draft: true, waiting: 0, missingOriginals: 0, photos: [],
  });
  assert.equal((await open().service.state()).albums.length, 2);

  await upload(['2026-winter/a.jpg']);

  const { draft, count, waiting } = await album('2026-winter');
  assert.deepEqual({ draft, count, waiting }, { draft: false, count: 1, waiting: 1 });
  assert.deepEqual(staging.drafts(), []);
  assert.ok(s3.objects.has('2026-winter/.web/a.jpg'));
});

test('an album name must be new and usable', async (t) => {
  const { service } = setUp(t, { entries: [{ key: 'left-over/a.jpg', localPath: '/photos/a.jpg' }] });
  await service.createAlbum('Winter');

  for (const name of ['Fall', ' FALL ', 'winter', 'Left over']) {
    await assert.rejects(service.createAlbum(name), refused(409, 'exists'));
  }
  for (const name of ['', '!!', 'Client', 'data', undefined]) await assert.rejects(service.createAlbum(name), refused(400));
});

test('a finished batch publishes once', async (t) => {
  const { upload, publishes, published, queue, service, staging, json } = setUp(t);

  const job = await upload(['fall/c.jpg', 'fall/d.jpg']);
  await published();

  assert.deepEqual([job.kind, job.album, job.state, job.total, job.done, job.message], ['photos', 'fall', 'done', 2, 2, null]);
  assert.deepEqual(job.items.map(({ key, state, note, error }) => ({ key, state, note, error })), [
    { key: 'fall/c.jpg', state: 'done', note: null, error: null },
    { key: 'fall/d.jpg', state: 'done', note: null, error: null },
  ]);
  assert.ok(job.bytesDone > 0);
  assert.equal(publishes.length, 1);
  assert.deepEqual(queue.load().map(({ key }) => key).sort(), ['fall/c.jpg', 'fall/d.jpg']);
  for (const { localPath } of queue.load()) assert.deepEqual(readFileSync(localPath), IMAGE);
  assert.deepEqual(staging.uploads(), []);
  assert.deepEqual((await service.status()).interrupted, []);
  assert.deepEqual(json('exif-cache.json')['fall/c.jpg'], {});
});

test('a batch with a failure does not publish, says why, and its failed photos can be started again', async (t) => {
  const { service, s3, stage, finished, published, publishes, queue } = setUp(t);
  const { id: good } = await stage('fall/c.jpg');
  const { id: bad } = await stage('fall/d.jpg');
  s3.failOn('PutObjectCommand', 'fall/.web/d.jpg', new Error('socket hang up'));

  const first = await finished(await service.startUpload({ album: 'fall', ids: [good, bad] }));

  assert.deepEqual([first.state, first.done, first.code], ['failed', 1, undefined]);
  assert.match(first.message, /Not published: 1 photo\(s\) failed/);
  assert.deepEqual(first.items.map(({ id, state, error }) => [id, state, error]), [[good, 'done', null], [bad, 'failed', 'socket hang up']]);
  assert.equal(publishes.length, 0);
  assert.deepEqual((await service.status()).interrupted, [{ id: bad, key: 'fall/d.jpg' }]);

  s3.failOn('PutObjectCommand', 'fall/.web/d.jpg', null);
  const second = await finished(await service.startUpload({ album: 'fall', ids: [bad] }));
  await published();

  assert.equal(second.state, 'done');
  assert.equal(publishes.length, 1);
  assert.equal(queue.load().length, 2);
  // Only the newest finished job for an album is kept.
  assert.deepEqual((await service.status()).jobs.map(({ id }) => id), [second.id]);
});

test('photos whose camera details were not saved stay staged, and are put right by starting again', async (t) => {
  const { service, s3, stage, finished, publishes, published, json } = setUp(t);
  const { id } = await stage('fall/c.jpg');
  s3.failOn('PutObjectCommand', 'exif-cache.json', new Error('socket hang up'));

  const job = await finished(await service.startUpload({ album: 'fall', ids: [id] }));

  assert.equal(job.state, 'failed');
  assert.match(job.message, /camera details could not be saved: socket hang up/);
  assert.deepEqual((await service.status()).interrupted, [{ id, key: 'fall/c.jpg' }]);

  s3.failOn('PutObjectCommand', 'exif-cache.json', null);
  assert.equal((await finished(await service.startUpload({ album: 'fall', ids: [id] }))).state, 'done');
  await published();
  assert.equal(publishes.length, 1);
  assert.deepEqual(json('exif-cache.json')['fall/c.jpg'], {});
});

test('an album held back for an older photo says what to do', async (t) => {
  const { upload, publishes } = setUp(t, { objects: { ...FALL, 'exif-cache.json': '{"fall/a.jpg":{}}' } });

  const job = await upload(['fall/c.jpg']);

  assert.equal(job.state, 'failed');
  assert.match(job.message, /1 photo\(s\) in this album lack camera details[\s\S]*npm run process/);
  assert.equal(publishes.length, 0);
});

test('only photos that are staged for the album can be started, and each only once', async (t) => {
  const { service, stage, hooks, finished, staging } = setUp(t);
  const { id } = await stage('fall/c.jpg');
  await service.createAlbum('Winter');

  await assert.rejects(service.startUpload({ album: 'fall', ids: [] }), refused(400));
  await assert.rejects(service.startUpload({ album: 'fall', ids: [id, 'none'] }), refused(404));
  await assert.rejects(service.startUpload({ album: 'winter', ids: [id] }), refused(400));

  const { reached, release } = pause(hooks, 'PutObjectCommand', 'fall/.web/c.jpg');
  const started = await service.startUpload({ album: 'fall', ids: [id] });
  await reached;
  await assert.rejects(service.startUpload({ album: 'fall', ids: [id] }), refused(409, 'busy'));
  await assert.rejects(service.discardUploads([id]), refused(409, 'busy'));
  await assert.rejects(stage('fall/c.jpg', { replace: true }), refused(409, 'busy'));
  // Another photo may still be added.
  await stage('fall/d.jpg');
  release();

  assert.equal((await finished(started)).state, 'done');
  assert.deepEqual(staging.uploads().map(({ key }) => key), ['fall/d.jpg']);
});

test('replacing a photo clears its old small copies from the CDN, and a failure there is a warning', async (t) => {
  const { upload, cleared } = setUp(t);
  assert.equal((await upload(['fall/a.jpg'], { replace: true })).state, 'done');
  assert.deepEqual(cleared, ['fall/.thumbnails/a.jpg', 'fall/.web/a.jpg']);

  const failing = setUp(t, { clear: async () => { throw new Error('Throttling'); } });
  const job = await failing.upload(['fall/a.jpg'], { replace: true });
  assert.equal(job.state, 'done');
  assert.match(job.message, /CDN could not be cleared: Throttling/);
  assert.match((await failing.service.deletePhoto('fall/a.jpg')).warning, /Throttling/);
  assert.match((await failing.service.renameAlbum({ from: 'fall', name: 'Autumn' })).warning, /Throttling/);
  assert.match((await failing.service.deleteAlbum('autumn')).warning, /Throttling/);
});

// ── restarts, replacements and the sweep ──────────────────────────────────────

test('an upload that stopped after its original was queued resumes without losing it', async (t) => {
  const { stage, queue, staging, open, finished, folders } = setUp(t);
  const { id } = await stage('fall/c.jpg');
  const [{ key, localPath }] = staging.uploads();
  // The admin died before the upload left the record.
  await queue.add({ key, localPath });

  const { service } = open();
  assert.deepEqual((await service.status()).interrupted, [{ id, key }]);

  // The original is uploaded first, and its copy stays for the resumed upload.
  await finished(await service.startOriginals(), service);
  assert.deepEqual(folders(), [id]);

  assert.equal((await finished(await service.startUpload({ album: 'fall', ids: [id] }), service)).state, 'done');
  assert.deepEqual(queue.load(), [{ key, localPath }]);
  assert.equal((await finished(await service.startOriginals(), service)).state, 'done');
  assert.deepEqual([queue.load(), folders()], [[], []]);
});

test('discarding an upload whose original is queued keeps the copy', async (t) => {
  const { service, stage, queue, staging, folders } = setUp(t);
  const queued = await stage('fall/c.jpg');
  const other = await stage('fall/d.jpg');
  await queue.add({ key: 'fall/c.jpg', localPath: staging.uploads()[0].localPath });

  await service.discardUploads([queued.id, other.id]);

  assert.deepEqual(staging.uploads(), []);
  assert.deepEqual(folders(), [queued.id]);
});

test('start-up removes copies that nothing refers to', async (t) => {
  const { stage, staging, open, folders } = setUp(t);
  const { id } = await stage('fall/c.jpg');
  staging.finish((await stage('fall/d.jpg')).id);

  open();

  assert.deepEqual(folders(), [id]);
});

test('a photo replaced while its older original uploads keeps the newer one', async (t) => {
  const { service, upload, hooks, finished, jobOf, queue, s3, folders } = setUp(t);
  await upload(['fall/c.jpg']);
  const [older] = queue.load();

  const { reached, release } = pause(hooks, 'PutObjectCommand', 'fall/c.jpg');
  const originals = await service.startOriginals();
  await reached;
  // Its job ends, and sweeps, while the older copy is still being sent.
  assert.equal((await upload(['fall/c.jpg'], { replace: true, body: NEWER_IMAGE })).state, 'done');
  assert.equal((await jobOf(originals)).state, 'running');
  assert.ok(existsSync(older.localPath));
  release();

  assert.equal((await finished(originals)).state, 'done');
  const [newer] = queue.load();
  assert.notEqual(newer.localPath, older.localPath);
  assert.deepEqual(folders(), [newer.localPath.split('/').at(-2)]);

  await finished(await service.startOriginals());
  assert.deepEqual(s3.objects.get('fall/c.jpg'), NEWER_IMAGE);
  assert.deepEqual([queue.load(), folders()], [[], []]);
});

test('a job that ends during another drop leaves the copy being written', async (t) => {
  const { service, upload, staging } = setUp(t);
  const stream = new PassThrough();
  const dropping = service.stagePhoto({ album: 'fall', filename: 'd.jpg', stream });
  stream.write('first half, ');
  await delay(5);

  await upload(['fall/c.jpg']);
  stream.end('second half');

  const { id } = await dropping;
  const [record] = staging.uploads();
  assert.equal(record.id, id);
  assert.equal(readFileSync(record.localPath, 'utf8'), 'first half, second half');
});

// ── originals ─────────────────────────────────────────────────────────────────

test('only one originals job runs at a time, here or in a terminal', async (t) => {
  const { service, upload, hooks, finished, deps, s3 } = setUp(t);
  await assert.rejects(service.startOriginals(), refused(400));
  await upload(['fall/c.jpg']);

  const unlock = await deps.lockOriginals();
  await assert.rejects(service.startOriginals(), refused(409, 'busy'));
  unlock();

  const { reached, release } = pause(hooks, 'PutObjectCommand', 'fall/c.jpg');
  const [started, second] = await Promise.allSettled([service.startOriginals(), service.startOriginals()]);
  await reached;
  assert.ok(refused(409, 'busy')(second.reason));
  await assert.rejects(service.startOriginals(), refused(409, 'busy'));
  await assert.rejects(deps.lockOriginals(), { code: 'ELOCKED' });
  release();

  const job = await finished(started.value);
  assert.deepEqual([job.kind, job.album, job.state, job.done, job.bytesDone], ['originals', null, 'done', 1, IMAGE.length]);
  assert.deepEqual(s3.objects.get('fall/c.jpg'), IMAGE);
  (await deps.lockOriginals())();
});

test('an original that is gone is reported, and one that fails stays waiting', async (t) => {
  const { service, upload, finished, queue, s3, folders } = setUp(t, { entries: [{ key: 'fall/b.jpg', localPath: '/none/b.jpg' }] });
  await upload(['fall/c.jpg']);
  s3.failOn('PutObjectCommand', 'fall/c.jpg', new Error('socket hang up'));

  const job = await finished(await service.startOriginals());

  assert.equal(job.state, 'failed');
  assert.match(job.message, /1 original\(s\) failed[\s\S]*1 original\(s\) could not be found/);
  assert.match(job.items[0].error, /no longer at \/none\/b\.jpg/);
  assert.equal(job.items[1].error, 'socket hang up');
  assert.deepEqual(queue.load().map(({ key }) => key), ['fall/c.jpg']);
  assert.equal(folders().length, 1);
});

// ── one thing at a time ───────────────────────────────────────────────────────

test('rename, delete and photo delete are refused while a job uses that album', async (t) => {
  const { service, stage, upload, hooks, finished, s3 } = setUp(t, { objects: { ...FALL, 'other/.web/a.jpg': 'web' } });
  const refuseAll = async () => {
    await assert.rejects(service.renameAlbum({ from: 'fall', name: 'Autumn' }), refused(409, 'busy'));
    await assert.rejects(service.deleteAlbum('fall'), refused(409, 'busy'));
    await assert.rejects(service.deletePhoto('fall/a.jpg'), refused(409, 'busy'));
  };
  const { id } = await stage('fall/c.jpg');

  const photos = pause(hooks, 'PutObjectCommand', 'fall/.web/c.jpg');
  const photosJob = await service.startUpload({ album: 'fall', ids: [id] });
  await photos.reached;
  await refuseAll();
  await service.setFavorite({ key: 'fall/a.jpg', favorite: true });
  await service.deletePhoto('other/a.jpg');
  photos.release();
  await finished(photosJob);

  const originals = pause(hooks, 'PutObjectCommand', 'fall/c.jpg');
  const originalsJob = await service.startOriginals();
  await originals.reached;
  await refuseAll();
  assert.equal((await upload(['fall/d.jpg'])).state, 'done');
  originals.release();
  await finished(originalsJob);

  assert.ok(s3.objects.has('fall/a.jpg'));
  await service.deletePhoto('fall/a.jpg');
  await service.deleteAlbum('fall');
  assert.deepEqual([...s3.objects.keys()].filter(key => key.startsWith('fall/')), []);
});

test('nothing else touches an album being renamed, and its own rename is not called unfinished', async (t) => {
  const { service, stage, hooks } = setUp(t);
  const { reached, release } = pause(hooks, 'CopyObjectCommand', 'autumn/a.jpg');

  const renaming = service.renameAlbum({ from: 'fall', name: 'Autumn' });
  await reached;
  await assert.rejects(stage('fall/c.jpg'), refused(409, 'busy'));
  await assert.rejects(service.setCover('autumn/a.jpg'), refused(409, 'busy'));
  await assert.rejects(service.createAlbum('Autumn'), refused(409, 'busy'));
  await assert.rejects(service.finishRename(), refused(409, 'busy'));
  assert.equal((await service.status()).unfinishedRename, null);
  release();

  assert.deepEqual(await renaming, { slug: 'autumn' });
});

// ── albums ────────────────────────────────────────────────────────────────────

test('a rename carries photos, waiting originals, staged uploads and drafts', async (t) => {
  const { service, upload, stage, staging, queue, s3, publishes, published } = setUp(t);
  await upload(['fall/c.jpg']);
  await published();
  const { id } = await stage('fall/d.jpg');

  assert.deepEqual(await service.renameAlbum({ from: 'fall', name: '2026 Autumn' }), { slug: '2026-autumn' });
  await published();

  assert.deepEqual(staging.uploads().map(({ key }) => key), ['2026-autumn/d.jpg']);
  assert.deepEqual(queue.load().map(({ key }) => key), ['2026-autumn/c.jpg']);
  assert.ok(s3.objects.has('2026-autumn/a.jpg'));
  assert.equal(publishes.length, 2);
  assert.deepEqual((await service.state()).albums.map(album => album.id), ['2026-autumn']);
  await service.startUpload({ album: '2026-autumn', ids: [id] });
});

test('renames that make no sense are refused', async (t) => {
  const { service, s3 } = setUp(t);
  await service.createAlbum('Winter');
  const before = [...s3.objects.keys()];

  await assert.rejects(service.renameAlbum({ from: 'fall', name: 'Winter' }), refused(409, 'exists'));
  await assert.rejects(service.renameAlbum({ from: 'fall', name: 'Fall' }), refused(400));
  await assert.rejects(service.renameAlbum({ from: 'fall', name: 'API' }), refused(400));
  await assert.rejects(service.renameAlbum({ from: 'none', name: 'Spring' }), refused(404));
  await assert.rejects(service.finishRename(), refused(404));

  assert.deepEqual([...s3.objects.keys()], before);
});

test('renaming or deleting a draft changes nothing in S3 and publishes nothing', async (t) => {
  const { service, stage, staging, s3, hooks, publishes, folders, cleared } = setUp(t);
  await service.createAlbum('Winter');
  await stage('winter/a.jpg');
  const before = [...s3.objects.keys()];
  const changes = [];
  hooks.onSend = async (name) => { if (!/^(Get|List|Head)/.test(name)) changes.push(name); };

  assert.deepEqual(await service.renameAlbum({ from: 'winter', name: 'Snow' }), { slug: 'snow' });
  assert.deepEqual([staging.drafts(), staging.uploads()[0].key], [['snow'], 'snow/a.jpg']);

  await service.deleteAlbum('snow');
  assert.deepEqual([staging.drafts(), staging.uploads(), folders()], [[], [], []]);
  await assert.rejects(service.deleteAlbum('snow'), refused(404));

  assert.deepEqual([...s3.objects.keys()], before);
  assert.deepEqual([changes, cleared, publishes], [[], [], []]);
});

test('while a rename is unfinished, both albums are left alone until it is finished', async (t) => {
  const { service, s3, stage, staging, album } = setUp(t);
  const { id } = await stage('fall/c.jpg');
  s3.failOn('DeleteObjectCommand', 'fall/a.jpg', new Error('socket hang up'));
  await assert.rejects(service.renameAlbum({ from: 'fall', name: 'Autumn' }), /stopped partway/);

  assert.deepEqual((await service.status()).unfinishedRename, { from: 'fall', to: 'autumn' });
  const attempts = {
    stage: () => stage('fall/x.jpg'),
    'stage into the new name': () => stage('autumn/x.jpg'),
    upload: () => service.startUpload({ album: 'fall', ids: [id] }),
    favorite: () => service.setFavorite({ key: 'autumn/a.jpg', favorite: true }),
    cover: () => service.setCover('fall/a.jpg'),
    'photo delete': () => service.deletePhoto('fall/a.jpg'),
    'album delete': () => service.deleteAlbum('autumn'),
    rename: () => service.renameAlbum({ from: 'fall', name: 'Spring' }),
    create: () => service.createAlbum('Autumn'),
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    await assert.rejects(attempt(), refused(409, 'renaming'), name);
  }

  s3.failOn('DeleteObjectCommand', 'fall/a.jpg', null);
  assert.deepEqual(await service.finishRename(), { slug: 'autumn' });

  assert.equal((await service.status()).unfinishedRename, null);
  assert.equal((await album('autumn')).count, 2);
  assert.deepEqual(staging.uploads().map(({ key }) => key), ['autumn/c.jpg']);
});

// ── photos ────────────────────────────────────────────────────────────────────

test('the last photo of an album can be deleted', async (t) => {
  const { service, s3, album, published, publishes } = setUp(t);

  await service.deletePhoto('fall/a.jpg');
  await service.deletePhoto('fall/b.jpg');
  await published();

  assert.equal(await album('fall'), undefined);
  assert.deepEqual([...s3.objects.keys()].filter(key => key.startsWith('fall/')), []);
  assert.ok(publishes.length >= 1);
});

test('deleting a photo also removes its waiting and staged originals', async (t) => {
  const { service, upload, stage, queue, staging, folders } = setUp(t);
  await upload(['fall/c.jpg']);
  await stage('fall/c.jpg', { replace: true });
  assert.equal(folders().length, 2);

  await service.deletePhoto('fall/c.jpg');

  assert.deepEqual([queue.load(), staging.uploads(), folders()], [[], [], []]);
});

test('only a photo can be deleted or edited, never the files beside the albums', async (t) => {
  const { service, s3 } = setUp(t);
  const before = [...s3.objects.keys()];

  for (const key of ['exif-cache.json', 'a.jpg', 'fall/.web/a.jpg', 'fall/', 'data/photos.jpg', '.hidden/a.jpg', '', undefined, 7]) {
    await assert.rejects(service.deletePhoto(key), refused(400));
    await assert.rejects(service.setCover(key), refused(400));
    await assert.rejects(service.setFavorite({ key, favorite: true }), refused(400));
  }
  await assert.rejects(service.setFavorite({ key: 'fall/a.jpg' }), refused(400));

  assert.deepEqual([...s3.objects.keys()], before);
});

test('favorites and covers are saved, and setting one twice changes nothing', async (t) => {
  const { service, json } = setUp(t);

  await service.setFavorite({ key: 'fall/b.jpg', favorite: true });
  await service.setFavorite({ key: 'fall/b.jpg', favorite: true });
  await service.setCover('fall/b.jpg');
  assert.deepEqual(json('favorites.json'), ['fall/b.jpg']);
  assert.deepEqual(json('album-covers.json'), { fall: 'b.jpg' });

  await service.setFavorite({ key: 'fall/b.jpg', favorite: false });
  assert.deepEqual(json('favorites.json'), []);
});

// ── publishing ────────────────────────────────────────────────────────────────

const failingPublish = () => {
  const outcome = { error: new Error('Refusing to publish') };
  return { outcome, publish: async () => { if (outcome.error) throw outcome.error; } };
};

test('a change that saved but failed to publish reports publish.state failed', async (t) => {
  const { publish, outcome } = failingPublish();
  const { service, published, json } = setUp(t, { publish });

  await service.setCover('fall/b.jpg');

  assert.deepEqual(json('album-covers.json'), { fall: 'b.jpg' });
  const failed = await published();
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /saved, but they are not live yet: Refusing to publish/);

  outcome.error = expired();
  await service.publish();
  const { code, command } = await published();
  assert.deepEqual([code, command], ['sign-in', 'aws sso login --profile personal']);
});

test('publish() clears it', async (t) => {
  const { publish, outcome } = failingPublish();
  const { service, published } = setUp(t, { publish });
  await service.setCover('fall/b.jpg');
  assert.equal((await published()).state, 'failed');

  outcome.error = null;
  await service.publish();
  assert.equal((await service.status()).publish.state, 'running');

  assert.deepEqual(await published(), { state: 'idle', message: null });
});

test('an earlier publish that fails late does not hide a later one', async (t) => {
  const settle = [];
  const { service } = setUp(t, { publish: () => new Promise((resolve, reject) => { settle.push({ resolve, reject }); }) });
  await service.publish();
  await service.publish();

  settle[0].reject(new Error('too early'));
  await nextTurn();
  assert.equal((await service.status()).publish.state, 'running');
  settle[1].resolve();
  await nextTurn();
  assert.equal((await service.status()).publish.state, 'idle');
});

// ── damage and sign-in ────────────────────────────────────────────────────────

test('a damaged queue stops uploads and leaves staged copies alone', async (t) => {
  const { service, stage, staging, paths, open, folders } = setUp(t);
  const { id } = await stage('fall/c.jpg');
  staging.finish((await stage('fall/d.jpg')).id);
  const before = folders();
  writeFileSync(paths.queue, '[{"key": "fa');
  const naming = (error) => error.status === 500 && error.message.includes(paths.queue);

  const { service: reopened } = open();
  for (const attempt of [
    () => stage('fall/e.jpg'),
    () => service.startUpload({ album: 'fall', ids: [id] }),
    () => service.startOriginals(),
    () => service.discardUploads([id]),
    () => service.deletePhoto('fall/a.jpg'),
    () => reopened.status(),
  ]) await assert.rejects(attempt(), naming);

  assert.deepEqual(folders(), before);
  assert.equal(staging.uploads().length, 1);
  assert.equal(readFileSync(paths.queue, 'utf8'), '[{"key": "fa');
});

test('a full disk is reported by name, with nothing kept', async (t) => {
  const { service, folders, staging } = setUp(t);
  const stream = Readable.from((async function* chunks() {
    yield Buffer.from('half');
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  }()));

  await assert.rejects(service.stagePhoto({ album: 'fall', filename: 'c.jpg', stream }), refused(507, 'disk-full'));
  assert.deepEqual([folders(), staging.uploads()], [[], []]);
});

test('an expired sign-in maps to 401 and the next call after signing in works', async (t) => {
  let signedIn = false;
  const context = setUp(t);
  const { deps, staging } = context;
  // A client keeps the sign-in it was made with.
  const createClient = () => (signedIn ? deps.createClient() : { ...deps.createClient(), send: async () => { throw expired(); } });
  const service = createService({ ...deps, staging, createClient });

  for (const attempt of [
    () => service.state(),
    () => service.createAlbum('Winter'),
    () => service.setCover('fall/a.jpg'),
    () => service.renameAlbum({ from: 'fall', name: 'Autumn' }),
    () => service.deleteAlbum('fall'),
  ]) {
    await assert.rejects(attempt(), (error) => refused(401, 'sign-in')(error) && error.command === 'aws sso login --profile personal');
  }
  await service.status();

  signedIn = true;
  assert.equal((await service.state()).albums.length, 1);
  assert.deepEqual(await service.renameAlbum({ from: 'fall', name: 'Autumn' }), { slug: 'autumn' });
});

test('a job hit by an expired sign-in keeps everything staged and can be started again', async (t) => {
  const { service, stage, hooks, finished, published, publishes, queue, folders } = setUp(t);
  const ids = [(await stage('fall/c.jpg')).id, (await stage('fall/d.jpg')).id];
  let sends = 0;
  let saved = false;
  // Each point in a job's work at which the sign-in can run out.
  const cutOffs = {
    'before the listing': (name) => name === 'ListObjectsV2Command',
    'during the uploads': (name) => name === 'PutObjectCommand',
    'before the camera details': (name, key) => key === 'exif-cache.json',
    'before the album is checked': (name, key) => {
      if (saved) return true;
      saved = name === 'PutObjectCommand' && key === 'exif-cache.json';
      return false;
    },
  };

  for (const [when, isCutOff] of Object.entries(cutOffs)) {
    sends = 0;
    hooks.onSend = async (name, key) => {
      if (!isCutOff(name, key)) return;
      sends += 1;
      throw expired();
    };
    const job = await finished(await service.startUpload({ album: 'fall', ids }));

    assert.deepEqual([job.state, job.code, job.command], ['failed', 'sign-in', 'aws sso login --profile personal'], when);
    assert.deepEqual((await service.status()).interrupted.map(({ id }) => id), ids, when);
    assert.ok(sends <= ids.length, `${when}: retried`);
  }
  assert.equal(publishes.length, 0);

  hooks.onSend = async () => {};
  assert.equal((await finished(await service.startUpload({ album: 'fall', ids }))).state, 'done');
  await published();
  assert.equal(publishes.length, 1);

  hooks.onSend = async () => { throw expired(); };
  assert.equal((await finished(await service.startOriginals())).code, 'sign-in');
  assert.equal(queue.load().length, 2);
  assert.equal(folders().length, 2);

  hooks.onSend = async () => {};
  assert.equal((await finished(await service.startOriginals())).state, 'done');
  assert.deepEqual(folders(), []);
});

test('at most 20 jobs are kept', async (t) => {
  const { service, finished } = setUp(t);
  for (let i = 0; i < 22; i += 1) {
    const { slug } = await service.createAlbum(`Album ${i}`);
    const { id } = await service.stagePhoto({ album: slug, filename: 'a.jpg', stream: Readable.from([IMAGE]) });
    await finished(await service.startUpload({ album: slug, ids: [id] }));
  }

  const { jobs } = await service.status();
  assert.equal(jobs.length, 20);
  assert.equal(jobs.at(-1).album, 'album-21');
});
