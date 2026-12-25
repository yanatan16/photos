import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { PassThrough, Readable } from 'stream';
import { setImmediate as nextTurn, setTimeout as delay } from 'timers/promises';
import sharp from 'sharp';
import { createService, liveDependencies } from './service.js';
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
const setUp = async (t, { objects = FALL, entries = [], ...overrides } = {}) => {
  const parent = tempDir(t);
  const s3 = createFakeS3(objects);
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

  // The admin of a project in that folder, not yet started.
  const projectIn = (root) => {
    const paths = {
      queue: join(root, 'queue.json'),
      state: join(root, 'state.json'),
      staged: join(root, 'staged'),
      record: join(root, 'rename.json'),
    };
    const lock = (name) => createFileLock({ path: join(root, name), timeoutMs: 0 });
    const deps = {
      createClient: () => client,
      bucketName: 'bucket',
      publicUrl: 'https://photos.invalid',
      queue: createPendingQueue({ path: paths.queue }),
      staging: createStaging({ dir: paths.staged, statePath: paths.state }),
      recordPath: paths.record,
      lockAdmin: lock('admin.lock'),
      lockAlbums: lock('albums.lock'),
      lockEdits: noLock,
      lockOriginals: lock('originals.lock'),
      clear: async (keys) => { cleared.push(...keys); },
      publish: async () => { publishes.push(Date.now()); },
      retry: { attempts: 2, baseDelayMs: 1 },
      ...overrides,
    };
    return { root, paths, deps, service: createService(deps) };
  };

  const root = join(parent, 'project');
  mkdirSync(root);
  if (entries.length > 0) writeFileSync(join(root, 'queue.json'), JSON.stringify(entries));
  const { paths, deps, service } = projectIn(root);
  const { queue, staging } = deps;
  await service.start();

  // Closes the admin and opens it again.
  const reopen = async () => {
    await service.stop();
    const next = projectIn(root);
    await next.service.start();
    return next;
  };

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
    parent,
    root,
    paths,
    s3,
    queue,
    cleared,
    publishes,
    hooks,
    deps,
    projectIn,
    reopen,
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

// Holds back the first command that matches until it is let go, or fails it then.
const pause = (hooks, name, key) => {
  let release;
  let fail;
  let isFirst = true;
  const released = new Promise((resolve, reject) => { release = resolve; fail = reject; });
  let arrived;
  const reached = new Promise((resolve) => { arrived = resolve; });
  hooks.onSend = async (command, target) => {
    if (!isFirst || command !== name || target !== key) return;
    isFirst = false;
    arrived();
    await released;
  };
  return { reached, release, fail };
};

// ── set-up ────────────────────────────────────────────────────────────────────

test('createService refuses to fall back on anything real', async (t) => {
  const { deps } = await setUp(t);

  assert.throws(() => createService(), /needs createClient/);
  for (const name of Object.keys(deps).filter(key => key !== 'retry')) {
    assert.throws(() => createService({ ...deps, [name]: undefined }), new RegExp(`needs ${name}\\.`));
  }
});

// ── what may be added ─────────────────────────────────────────────────────────

test('refuses unsupported files by name', async (t) => {
  const { stage, folders } = await setUp(t);

  for (const name of ['a.cr3', 'a.HEIC', 'a.heic', 'a.tiff', 'a.xmp', 'jpg']) {
    await assert.rejects(stage(`fall/${name}`), (error) => refused(415)(error) && error.message.includes(name));
  }
  assert.deepEqual(folders(), []);
});

test('refuses file names with a slash, a leading dot or control characters', async (t) => {
  const { service, folders } = await setUp(t);

  for (const filename of ['x/a.jpg', '../a.jpg', '.a.jpg', '.web', 'a\n.jpg', 'a\0.jpg', 'a\u0085.jpg', '', undefined, `${'a'.repeat(252)}.jpg`]) {
    await assert.rejects(service.stagePhoto({ album: 'fall', filename, stream: Readable.from([IMAGE]) }), refused(400));
  }
  await assert.rejects(service.stagePhoto({ album: 'none', filename: 'a.jpg', stream: Readable.from([IMAGE]) }), refused(404));
  assert.deepEqual(folders(), []);
});

test('an existing file name needs replace', async (t) => {
  const { stage, staging, folders } = await setUp(t, { entries: [{ key: 'fall/waiting.jpg', localPath: '/photos/waiting.jpg' }] });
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
  const { service, hooks, folders } = await setUp(t);
  const stream = new PassThrough();
  hooks.onSend = () => delay(5);

  const staged = service.stagePhoto({ album: 'fall', filename: 'c.jpg', stream });
  stream.destroy(new Error('aborted'));

  await assert.rejects(staged, { name: 'AdminError' });
  assert.deepEqual(folders(), []);
});

test('what is not an album is refused wherever one is named, and the live list is safe', async (t) => {
  const { service, s3 } = await setUp(t, { objects: { ...FALL, 'data/photos.json': '{}', 'client/x.jpg': 'x' } });
  const before = [...s3.objects.keys()];

  for (const album of ['data', 'client', 'api', 'p', 'assets', '', '.', '..', '.web', 'fall/x', undefined]) {
    const attempts = {
      stage: () => service.stagePhoto({ album, filename: 'a.jpg', stream: Readable.from([IMAGE]) }),
      upload: () => service.startUpload({ album, ids: ['x'] }),
      rename: () => service.renameAlbum({ from: album, name: 'Autumn' }),
      delete: () => service.deleteAlbum(album),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      await assert.rejects(attempt(), refused(400), `${name} ${album}`);
    }
  }

  assert.deepEqual([...s3.objects.keys()], before);
});

// ── opening and closing ───────────────────────────────────────────────────────

test('nothing runs before start(), and createService leaves the disk alone', async (t) => {
  const { projectIn, parent } = await setUp(t);
  const root = join(parent, 'other');
  mkdirSync(root);
  mkdirSync(join(root, 'staged', '00000000-0000-4000-8000-000000000000'), { recursive: true });

  const { service } = projectIn(root);

  for (const [name, method] of Object.entries(service)) {
    if (name !== 'start' && name !== 'stop') await assert.rejects(method({}), /has not been started/, name);
  }
  await service.stop();
  assert.deepEqual([readdirSync(root), readdirSync(join(root, 'staged')).length], [['staged'], 1]);

  await service.start();
  assert.deepEqual(readdirSync(join(root, 'staged')), []);
  await service.stop();
  await assert.rejects(service.status(), /has not been started/);
  assert.deepEqual(readdirSync(root), ['staged']);
});

test('a second admin is refused, and leaves what the first is copying', async (t) => {
  const { service, projectIn, root, staging, folders } = await setUp(t);
  const stream = new PassThrough();
  const dropping = service.stagePhoto({ album: 'fall', filename: 'c.jpg', stream });
  stream.write('first half, ');
  await delay(5);
  assert.equal(folders().length, 1);

  const { service: second } = projectIn(root);
  await assert.rejects(second.start(), (error) => refused(409, 'already-open')(error) && /already open/.test(error.message));
  await second.stop();
  await assert.rejects(second.start(), refused(409, 'already-open'));

  stream.end('second half');
  await dropping;
  assert.equal(readFileSync(staging.uploads()[0].localPath, 'utf8'), 'first half, second half');

  await service.stop();
  await second.start();
});

test('after the project folder is renamed, nothing is removed and the originals upload', async (t) => {
  const { service, upload, stage, parent, root, projectIn, finished, s3 } = await setUp(t);
  await upload(['fall/c.jpg']);
  const { id } = await stage('fall/d.jpg');
  await service.stop();
  const moved = join(parent, 'renamed');
  renameSync(root, moved);

  const { service: reopened, deps, paths } = projectIn(moved);
  await reopened.start();
  assert.equal(readdirSync(paths.staged).length, 2);

  assert.equal((await finished(await reopened.startUpload({ album: 'fall', ids: [id] }), reopened)).state, 'done');
  assert.equal((await finished(await reopened.startOriginals(), reopened)).state, 'done');
  for (const key of ['fall/c.jpg', 'fall/d.jpg']) assert.deepEqual(s3.objects.get(key), IMAGE);
  assert.deepEqual([deps.queue.load(), readdirSync(paths.staged)], [[], []]);
});

// ── state ─────────────────────────────────────────────────────────────────────

test('state describes albums, photos and what is waiting', async (t) => {
  const context = await setUp(t, { objects: { ...FALL, 'favorites.json': '["fall/b.jpg"]', 'album-covers.json': '{"fall":"b.jpg"}' } });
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
  const { service } = await setUp(t, { createClient: () => { throw new Error('no AWS here'); } });

  assert.deepEqual(Object.keys(await service.status()).sort(),
    ['interrupted', 'jobs', 'originals', 'publish', 'stagedBytes', 'unfinishedRename']);
  assert.deepEqual(await service.previewName('2026 Fall in Zürich!'), { slug: '2026-fall-in-zurich', name: 'Fall In Zurich', year: '2026' });
});

// ── uploading ─────────────────────────────────────────────────────────────────

test('a draft appears in state, then becomes an album after its first upload', async (t) => {
  const { service, album, upload, staging, s3 } = await setUp(t);

  assert.deepEqual(await service.createAlbum('2026 Winter'), { slug: '2026-winter' });
  assert.deepEqual(await album('2026-winter'), {
    id: '2026-winter', name: 'Winter', year: '2026', count: 0, cover: null, draft: true, waiting: 0, missingOriginals: 0, photos: [],
  });

  await upload(['2026-winter/a.jpg']);

  const { draft, count, waiting } = await album('2026-winter');
  assert.deepEqual({ draft, count, waiting }, { draft: false, count: 1, waiting: 1 });
  assert.deepEqual(staging.drafts(), []);
  assert.ok(s3.objects.has('2026-winter/.web/a.jpg'));
});

test('an album name must be new and usable', async (t) => {
  const { service } = await setUp(t, { entries: [{ key: 'left-over/a.jpg', localPath: '/photos/a.jpg' }] });
  await service.createAlbum('Winter');

  for (const name of ['Fall', ' FALL ', 'winter', 'Left over']) {
    await assert.rejects(service.createAlbum(name), refused(409, 'exists'));
  }
  for (const name of ['', '!!', 'Client', 'data', undefined]) await assert.rejects(service.createAlbum(name), refused(400));
});

test('a finished batch publishes once', async (t) => {
  const { upload, publishes, published, queue, service, staging, json } = await setUp(t);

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
  const { service, s3, stage, finished, published, publishes, queue } = await setUp(t);
  const { id: good } = await stage('fall/c.jpg');
  const { id: bad } = await stage('fall/d.jpg');
  s3.failOn('PutObjectCommand', 'fall/.web/d.jpg', new Error('socket hang up'));

  const first = await finished(await service.startUpload({ album: 'fall', ids: [good, bad] }));

  assert.deepEqual([first.state, first.done, first.code], ['failed', 1, undefined]);
  assert.match(first.message, /Not published\. 1 photo failed\. Try it again, or discard it and publish\./);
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
  const { service, s3, stage, finished, publishes, published, json } = await setUp(t);
  const { id } = await stage('fall/c.jpg');
  s3.failOn('PutObjectCommand', 'exif-cache.json', new Error('socket hang up'));

  const job = await finished(await service.startUpload({ album: 'fall', ids: [id] }));

  assert.equal(job.state, 'failed');
  assert.match(job.message, /Not published\. The camera details could not be saved: socket hang up/);
  assert.deepEqual((await service.status()).interrupted, [{ id, key: 'fall/c.jpg' }]);

  s3.failOn('PutObjectCommand', 'exif-cache.json', null);
  assert.equal((await finished(await service.startUpload({ album: 'fall', ids: [id] }))).state, 'done');
  await published();
  assert.equal(publishes.length, 1);
  assert.deepEqual(json('exif-cache.json')['fall/c.jpg'], {});
});

test('an album held back for an older photo says what to do', async (t) => {
  const { upload, publishes } = await setUp(t, { objects: { ...FALL, 'exif-cache.json': '{"fall/a.jpg":{}}' } });

  const job = await upload(['fall/c.jpg']);

  assert.equal(job.state, 'failed');
  assert.match(job.message, /Not published\. 1 photo in this album lacks camera details[\s\S]*npm run process/);
  assert.equal(publishes.length, 0);
});

test('only photos that are staged for the album can be started, and each only once', async (t) => {
  const { service, stage, hooks, finished, staging } = await setUp(t);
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
  const { upload, cleared } = await setUp(t);
  assert.equal((await upload(['fall/a.jpg'], { replace: true })).state, 'done');
  assert.deepEqual(cleared, ['fall/.thumbnails/a.jpg', 'fall/.web/a.jpg']);

  const failing = await setUp(t, { clear: async () => { throw new Error('Throttling'); } });
  const job = await failing.upload(['fall/a.jpg'], { replace: true });
  assert.equal(job.state, 'done');
  assert.match(job.message, /CDN could not be cleared: Throttling/);
  assert.match((await failing.service.deletePhoto('fall/a.jpg')).warning, /Throttling/);
  assert.match((await failing.service.renameAlbum({ from: 'fall', name: 'Autumn' })).warning, /Throttling/);
  assert.match((await failing.service.deleteAlbum('autumn')).warning, /Throttling/);
});

test('two batches in one album are checked and published once, by the last to finish', async (t) => {
  const { service, stage, hooks, finished, published, publishes } = await setUp(t);
  const { id: c } = await stage('fall/c.jpg');
  const { id: d } = await stage('fall/d.jpg');

  // The first has its photo in S3, and its camera details not yet saved.
  const { reached, release } = pause(hooks, 'GetObjectCommand', 'exif-cache.json');
  const first = await service.startUpload({ album: 'fall', ids: [c] });
  await reached;
  const second = await finished(await service.startUpload({ album: 'fall', ids: [d] }));

  assert.deepEqual([second.state, second.message, publishes.length], ['done', null, 0]);
  release();
  // Only the newest finished job is kept, but a running one always is.
  const last = await finished(first);
  await published();
  assert.deepEqual([last.state, last.message, publishes.length], ['done', null, 1]);
  assert.deepEqual((await service.status()).interrupted, []);
});

test('a batch that begins and ends while another is being checked does not make it fail', async (t) => {
  const { service, stage, hooks, finished, published, publishes } = await setUp(t);
  const { id: c } = await stage('fall/c.jpg');
  const { id: d } = await stage('fall/d.jpg');
  // The second read of the camera details is the check. It has been answered,
  // without the second batch, before that batch begins.
  let reads = 0;
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  let arrived;
  const reached = new Promise((resolve) => { arrived = resolve; });
  hooks.onSend = async (name, key) => {
    if (name !== 'ListObjectsV2Command' || key !== 'fall/') return;
    reads += 1;
    if (reads !== 2) return;
    arrived();
    await released;
  };

  const first = await service.startUpload({ album: 'fall', ids: [c] });
  await reached;
  const second = await finished(await service.startUpload({ album: 'fall', ids: [d] }));
  release();

  assert.equal(second.state, 'done');
  assert.deepEqual([(await finished(first)).state, (await finished(first)).message], ['done', null]);
  await published();
  assert.equal(publishes.length, 1);
});

test('when the last of two batches fails, it says the album was not published and why', async (t) => {
  const { service, stage, hooks, finished, publishes } = await setUp(t);
  const { id: c } = await stage('fall/c.jpg');
  const { id: d } = await stage('fall/d.jpg');

  const { reached, fail } = pause(hooks, 'PutObjectCommand', 'fall/.web/c.jpg');
  const first = await service.startUpload({ album: 'fall', ids: [c] });
  await reached;
  hooks.onSend = ((paused) => async (name, key) => {
    if (name === 'PutObjectCommand' && key === 'fall/.web/c.jpg') throw new Error('socket hang up');
    return paused(name, key);
  })(hooks.onSend);
  assert.equal((await finished(await service.startUpload({ album: 'fall', ids: [d] }))).state, 'done');
  fail(new Error('socket hang up'));

  const last = await finished(first);
  assert.equal(last.state, 'failed');
  assert.match(last.message, /^Not published\. 1 photo failed/);
  assert.equal(publishes.length, 0);
  assert.deepEqual((await service.status()).interrupted, [{ id: c, key: 'fall/c.jpg' }]);
});

test('a batch that fails before another ends leaves publishing to that one', async (t) => {
  const { service, stage, s3, hooks, finished, published, publishes } = await setUp(t);
  const { id: c } = await stage('fall/c.jpg');
  const { id: d } = await stage('fall/d.jpg');
  s3.failOn('PutObjectCommand', 'fall/.web/d.jpg', new Error('socket hang up'));

  const { reached, release } = pause(hooks, 'PutObjectCommand', 'fall/.web/c.jpg');
  const first = await service.startUpload({ album: 'fall', ids: [c] });
  await reached;
  const failed = await finished(await service.startUpload({ album: 'fall', ids: [d] }));
  assert.equal(failed.state, 'failed');
  // Whether the album is published is not yet known.
  assert.match(failed.message, /^1 photo failed/);
  release();

  assert.equal((await finished(first)).state, 'done');
  await published();
  assert.equal(publishes.length, 1);
});

test('an edit made while photos upload is published after them, once', async (t) => {
  const { service, stage, hooks, finished, published, publishes, json } = await setUp(t, { objects: { ...FALL, 'other/.web/a.jpg': 'web' } });
  const { id } = await stage('fall/c.jpg');
  const { reached, release } = pause(hooks, 'PutObjectCommand', 'fall/.web/c.jpg');
  const started = await service.startUpload({ album: 'fall', ids: [id] });
  await reached;

  await service.setFavorite({ key: 'fall/a.jpg', favorite: true });
  await service.setCover('other/a.jpg');
  await service.publish();
  await delay(5);

  assert.deepEqual(json('favorites.json'), ['fall/a.jpg']);
  const { publish } = await service.status();
  assert.equal(publish.state, 'running');
  assert.match(publish.message, /Waiting for photos to finish uploading/);
  assert.equal(publishes.length, 0);
  release();

  await finished(started);
  assert.deepEqual(await published(), { state: 'idle', message: null });
  assert.equal(publishes.length, 1);
});

test('an edit made during a batch that fails is still published', async (t) => {
  const { service, stage, hooks, finished, published, publishes, s3 } = await setUp(t);
  s3.failOn('PutObjectCommand', 'fall/.web/c.jpg', new Error('socket hang up'));
  const { id } = await stage('fall/c.jpg');
  const { reached, release } = pause(hooks, 'PutObjectCommand', 'fall/.thumbnails/c.jpg');
  const started = await service.startUpload({ album: 'fall', ids: [id] });
  await reached;
  await service.setCover('fall/a.jpg');
  release();

  const job = await finished(started);
  assert.equal(job.state, 'failed');
  // It would not be true that the album was not published.
  assert.match(job.message, /^1 photo failed/);
  await published();
  assert.equal(publishes.length, 1);
});

// ── restarts, replacements and the sweep ──────────────────────────────────────

test('an upload that stopped after its original was queued resumes without losing it', async (t) => {
  const { stage, queue, staging, reopen, finished, folders } = await setUp(t);
  const { id } = await stage('fall/c.jpg');
  const [{ key, localPath }] = staging.uploads();
  // The admin died before the upload left the record.
  await queue.add({ key, localPath });

  const { service } = await reopen();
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
  const { service, stage, queue, staging, folders } = await setUp(t);
  const queued = await stage('fall/c.jpg');
  const other = await stage('fall/d.jpg');
  await queue.add({ key: 'fall/c.jpg', localPath: staging.uploads()[0].localPath });

  await service.discardUploads([queued.id, other.id]);

  assert.deepEqual(staging.uploads(), []);
  assert.deepEqual(folders(), [queued.id]);
});

test('start-up removes copies that nothing refers to', async (t) => {
  const { service, stage, staging, reopen, folders } = await setUp(t);
  const { id } = await stage('fall/c.jpg');
  staging.finish((await stage('fall/d.jpg')).id);

  await service.createAlbum('Winter');

  const { service: reopened } = await reopen();

  assert.deepEqual(folders(), [id]);
  assert.deepEqual((await reopened.state()).albums.map(album => album.id), ['winter', 'fall']);
});

test('a photo replaced while its older original uploads keeps the newer one', async (t) => {
  const { service, upload, hooks, finished, jobOf, queue, s3, folders } = await setUp(t);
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
  const { service, upload, staging } = await setUp(t);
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
  const { service, upload, hooks, finished, deps, s3 } = await setUp(t);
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
  const { service, upload, finished, queue, s3, folders } = await setUp(t, { entries: [{ key: 'fall/b.jpg', localPath: '/none/b.jpg' }] });
  await upload(['fall/c.jpg']);
  s3.failOn('PutObjectCommand', 'fall/c.jpg', new Error('socket hang up'));

  const job = await finished(await service.startOriginals());

  assert.equal(job.state, 'failed');
  assert.match(job.message, /1 original failed[\s\S]*1 original could not be found/);
  assert.match(job.items[0].error, /no longer at \/none\/b\.jpg/);
  assert.equal(job.items[1].error, 'socket hang up');
  assert.deepEqual(queue.load().map(({ key }) => key), ['fall/c.jpg']);
  assert.equal(folders().length, 1);
});

test('a staged copy that could not be removed is noted on its photo', async (t) => {
  const { upload, service, finished, queue } = await setUp(t);
  const warn = t.mock.method(console, 'warn', () => {});
  await upload(['fall/c.jpg']);
  const folder = dirname(queue.load()[0].localPath);
  chmodSync(folder, 0o500);

  const job = await finished(await service.startOriginals());
  chmodSync(folder, 0o700);

  assert.equal(job.state, 'done');
  assert.match(job.items[0].note, /staged copy not removed/);
  // The sweep after the job tried again.
  assert.ok(warn.mock.calls[0].arguments[0].includes(folder));
});

// ── one thing at a time ───────────────────────────────────────────────────────

test('rename, delete and photo delete are refused while a job uses that album', async (t) => {
  const { service, stage, upload, hooks, finished, s3 } = await setUp(t, { objects: { ...FALL, 'other/.web/a.jpg': 'web' } });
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

test('whole-album changes wait for originals that a terminal is uploading', async (t) => {
  const { service, deps, s3 } = await setUp(t);
  const before = [...s3.objects.keys()];
  const unlock = await deps.lockOriginals();

  await assert.rejects(service.renameAlbum({ from: 'fall', name: 'Autumn' }), (error) =>
    refused(409, 'busy')(error) && /originals are being uploaded/.test(error.message));
  await assert.rejects(service.deleteAlbum('fall'), refused(409, 'busy'));
  assert.deepEqual([...s3.objects.keys()], before);
  // A draft has nothing that an original could land in.
  await service.createAlbum('Winter');
  await service.deleteAlbum('winter');

  unlock();
  await service.renameAlbum({ from: 'fall', name: 'Autumn' });
});

test('another album can be renamed while this admin uploads originals, which keeps terminals out until both end', async (t) => {
  const { service, upload, hooks, finished, deps } = await setUp(t, { objects: { ...FALL, 'other/a.jpg': 'original' } });
  await upload(['fall/c.jpg']);
  const originals = pause(hooks, 'PutObjectCommand', 'fall/c.jpg');
  const job = await service.startOriginals();
  await originals.reached;

  const isPut = hooks.onSend;
  const copy = pause(hooks, 'CopyObjectCommand', 'another/a.jpg');
  const isCopy = hooks.onSend;
  hooks.onSend = async (...command) => { await isPut(...command); await isCopy(...command); };
  const renaming = service.renameAlbum({ from: 'other', name: 'Another' });
  await copy.reached;
  originals.release();
  assert.equal((await finished(job)).state, 'done');
  await assert.rejects(deps.lockOriginals(), { code: 'ELOCKED' });
  copy.release();

  assert.deepEqual(await renaming, { slug: 'another' });
  (await deps.lockOriginals())();
});

test('renaming during a drop says that photos are being copied in', async (t) => {
  const { service } = await setUp(t);
  const stream = new PassThrough();
  const dropping = service.stagePhoto({ album: 'fall', filename: 'c.jpg', stream });

  await assert.rejects(service.renameAlbum({ from: 'fall', name: 'Autumn' }), (error) =>
    refused(409, 'busy')(error) && /still being copied in/.test(error.message));
  stream.end('photo');
  await dropping;
});

test('nothing else touches an album being renamed, and its own rename is not called unfinished', async (t) => {
  const { service, stage, hooks } = await setUp(t);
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
  const { service, upload, stage, staging, queue, s3, publishes, published } = await setUp(t);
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
  const { service, s3 } = await setUp(t);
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
  const { service, stage, staging, s3, hooks, publishes, folders, cleared } = await setUp(t);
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
  const { service, s3, stage, staging, album } = await setUp(t);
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

// The rename is cut off with one photo under both names, or under the old one
// alone, and a newer original of it waiting.
for (const [step, command, key] of [
  ['copying', 'CopyObjectCommand', 'autumn/.web/a.jpg'],
  ['deleting', 'DeleteObjectCommand', 'fall/a.jpg'],
]) {
  test(`originals wait for a rename that was cut off while ${step}, which can then be finished`, async (t) => {
    const { service, upload, finished, s3, queue, deps } = await setUp(t);
    await upload(['fall/a.jpg'], { replace: true, body: NEWER_IMAGE });
    s3.failOn(command, key, new Error('socket hang up'));
    await assert.rejects(service.renameAlbum({ from: 'fall', name: 'Autumn' }), /stopped partway/);
    s3.failOn(command, key, null);
    const before = new Map(s3.objects);

    await assert.rejects(service.startOriginals(), (error) =>
      refused(409, 'renaming')(error) && /"fall" to "autumn" is unfinished\. Finish it first/.test(error.message));
    assert.deepEqual(s3.objects, before);
    assert.equal(queue.load().length, 1);
    // Not left held.
    (await deps.lockOriginals())();

    assert.deepEqual(await service.finishRename(), { slug: 'autumn' });
    assert.equal((await finished(await service.startOriginals())).state, 'done');
    assert.deepEqual(s3.objects.get('autumn/a.jpg'), NEWER_IMAGE);
    assert.equal(s3.objects.has('fall/a.jpg'), false);
  });
}

test('originals of any album wait for an unfinished rename, and for one under way here', async (t) => {
  const { service, upload, hooks, s3 } = await setUp(t, { objects: { ...FALL, 'other/.web/a.jpg': 'web', 'exif-cache.json': '{"fall/a.jpg":{},"fall/b.jpg":{},"other/a.jpg":{}}' } });
  await upload(['other/c.jpg']);
  const { reached, release } = pause(hooks, 'CopyObjectCommand', 'autumn/a.jpg');
  s3.failOn('CopyObjectCommand', 'autumn/a.jpg', new Error('socket hang up'));

  const renaming = service.renameAlbum({ from: 'fall', name: 'Autumn' });
  await reached;
  await assert.rejects(service.startOriginals(), (error) => refused(409, 'busy')(error) && /being renamed/.test(error.message));
  release();
  await assert.rejects(renaming, /stopped partway/);
  await assert.rejects(service.startOriginals(), refused(409, 'renaming'));
});

// The rename is asked for after the originals, while those wait for the lock.
test('a rename that begins just before originals are let through keeps them out', async (t) => {
  const { service, upload, finished, s3, queue } = await setUp(t);
  await upload(['fall/c.jpg']);

  const [started, renamed] = await Promise.allSettled([
    service.startOriginals(), service.renameAlbum({ from: 'fall', name: 'Autumn' }),
  ]);

  assert.ok(refused(409, 'busy')(started.reason));
  assert.deepEqual(renamed.value, { slug: 'autumn' });
  assert.deepEqual(queue.load().map(({ key }) => key), ['autumn/c.jpg']);
  assert.equal((await finished(await service.startOriginals())).state, 'done');
  assert.deepEqual([s3.objects.has('fall/c.jpg'), s3.objects.get('autumn/c.jpg')], [false, IMAGE]);
});

test('an album delete whose last step fails once is finished by trying again', async (t) => {
  const { service, hooks, json, published, publishes } = await setUp(t, { objects: { ...FALL, 'favorites.json': '["fall/a.jpg"]' } });
  const { reached, fail } = pause(hooks, 'PutObjectCommand', 'favorites.json');

  const deleting = service.deleteAlbum('fall');
  await reached;
  fail(new Error('socket hang up'));

  assert.deepEqual(await deleting, {});
  await published();
  assert.deepEqual([json('favorites.json'), json('exif-cache.json'), publishes.length], [[], {}, 1]);
});

test('an album whose delete keeps failing is published as gone, and can be deleted again', async (t) => {
  const { service, s3, album, json, published, publishes } = await setUp(t, { objects: { ...FALL, 'favorites.json': '["fall/a.jpg"]' } });
  s3.failOn('PutObjectCommand', 'favorites.json', new Error('socket hang up'));

  await assert.rejects(service.deleteAlbum('fall'), (error) =>
    refused(500, 'unfinished')(error) && /stopped partway: socket hang up/.test(error.message));
  await published();
  assert.equal(publishes.length, 1);
  assert.equal(await album('fall'), undefined);
  assert.deepEqual(json('favorites.json'), ['fall/a.jpg']);

  s3.failOn('PutObjectCommand', 'favorites.json', null);
  assert.deepEqual(await service.deleteAlbum('fall'), {});
  assert.deepEqual([json('favorites.json'), json('exif-cache.json')], [[], {}]);
});

test('an album delete that is refused before it changes anything publishes nothing', async (t) => {
  const { service, deps, s3, publishes } = await setUp(t);
  const before = new Map(s3.objects);
  const unlock = await deps.lockAlbums();
  await assert.rejects(service.deleteAlbum('fall'), refused(409, 'busy'));
  unlock();
  assert.deepEqual([s3.objects, publishes.length], [before, 0]);
});

// ── photos ────────────────────────────────────────────────────────────────────

test('a photo is not deleted while a terminal uploads originals, which would bring it back', async (t) => {
  const { service, upload, queue, deps, s3, folders } = await setUp(t);
  await upload(['fall/c.jpg']);
  const before = new Map(s3.objects);
  const unlock = await deps.lockOriginals();

  await assert.rejects(service.deletePhoto('fall/c.jpg'), (error) =>
    refused(409, 'busy')(error) && /^Originals are being uploaded.*in a terminal\. Try again when that is done\./.test(error.message));
  assert.deepEqual(s3.objects, before);
  assert.deepEqual([queue.load().length, folders().length], [1, 1]);

  unlock();
  await service.deletePhoto('fall/c.jpg');
  assert.deepEqual([queue.load(), s3.objects.has('fall/.web/c.jpg')], [[], false]);
  (await deps.lockOriginals())();
});

test('a photo delete keeps terminals from uploading originals until all of it is done', async (t) => {
  const { service, hooks, deps } = await setUp(t);
  const last = pause(hooks, 'PutObjectCommand', 'exif-cache.json');

  const deleting = service.deletePhoto('fall/a.jpg');
  await last.reached;
  await assert.rejects(deps.lockOriginals(), { code: 'ELOCKED' });
  last.release();

  await deleting;
  (await deps.lockOriginals())();
});

test('while this admin uploads originals, only photos in other albums can be deleted', async (t) => {
  const { service, upload, hooks, finished, deps, s3 } = await setUp(t, { objects: { ...FALL, 'other/.web/a.jpg': 'web' } });
  await upload(['fall/c.jpg']);
  const originals = pause(hooks, 'PutObjectCommand', 'fall/c.jpg');
  const job = await service.startOriginals();
  await originals.reached;

  assert.deepEqual(await service.deletePhoto('other/a.jpg'), {});
  assert.equal(s3.objects.has('other/.web/a.jpg'), false);
  await assert.rejects(service.deletePhoto('fall/a.jpg'), refused(409, 'busy'));
  // The job still has it.
  await assert.rejects(deps.lockOriginals(), { code: 'ELOCKED' });
  originals.release();
  assert.equal((await finished(job)).state, 'done');
});

test('a photo whose staged copy cannot be discarded is still said to be deleted', async (t) => {
  const { service, stage, staging, s3, published, publishes } = await setUp(t);
  await stage('fall/a.jpg', { replace: true });
  staging.discard = () => { throw new Error('EPERM'); };

  await assert.rejects(service.deletePhoto('fall/a.jpg'), (error) =>
    /"a\.jpg" is deleted, but .*copy.*EPERM/.test(error.message) && !/recorded/.test(error.message));
  await published();
  assert.equal(publishes.length, 1);

  s3.failOn('PutObjectCommand', 'exif-cache.json', new Error('socket hang up'));
  s3.objects.set('exif-cache.json', Buffer.from('{"fall/a.jpg":{}}'));
  await assert.rejects(service.deletePhoto('fall/a.jpg'), /is deleted, but .*socket hang up[\s\S]*EPERM/);
});

test('the last photo of an album can be deleted', async (t) => {
  const { service, s3, album, published, publishes } = await setUp(t);

  await service.deletePhoto('fall/a.jpg');
  await service.deletePhoto('fall/b.jpg');
  await published();

  assert.equal(await album('fall'), undefined);
  assert.deepEqual([...s3.objects.keys()].filter(key => key.startsWith('fall/')), []);
  assert.ok(publishes.length >= 1);
});

test('deleting a photo also removes its waiting and staged originals', async (t) => {
  const { service, upload, stage, queue, staging, folders } = await setUp(t);
  await upload(['fall/c.jpg']);
  await stage('fall/c.jpg', { replace: true });
  assert.equal(folders().length, 2);

  await service.deletePhoto('fall/c.jpg');

  assert.deepEqual([queue.load(), staging.uploads(), folders()], [[], [], []]);
});

test('a photo whose cleanup fails once is cleaned up by trying again', async (t) => {
  const { service, hooks, json, published, publishes } = await setUp(t);
  const { reached, fail } = pause(hooks, 'PutObjectCommand', 'exif-cache.json');

  const deleting = service.deletePhoto('fall/a.jpg');
  await reached;
  fail(new Error('socket hang up'));

  assert.deepEqual(await deleting, {});
  await published();
  assert.deepEqual(json('exif-cache.json'), { 'fall/b.jpg': {} });
  assert.equal(publishes.length, 1);
});

test('a photo whose cleanup keeps failing is published as gone, and reported', async (t) => {
  const { service, s3, album, published, publishes, stage, staging } = await setUp(t);
  await stage('fall/a.jpg', { replace: true });
  s3.failOn('PutObjectCommand', 'exif-cache.json', new Error('socket hang up'));

  await assert.rejects(service.deletePhoto('fall/a.jpg'), (error) =>
    refused(500)(error) && /is deleted, but.*socket hang up/s.test(error.message) && !/Delete it again/.test(error.message));

  await published();
  assert.equal(publishes.length, 1);
  assert.deepEqual((await album('fall')).photos.map(({ key }) => key), ['fall/b.jpg']);
  assert.deepEqual(staging.uploads(), []);
});

test('a photo that could not be deleted is not published as gone', async (t) => {
  const { service, s3, publishes, album } = await setUp(t);
  s3.failOn('DeleteObjectCommand', 'fall/a.jpg', new Error('socket hang up'));

  await assert.rejects(service.deletePhoto('fall/a.jpg'), /socket hang up/);

  assert.equal(publishes.length, 0);
  assert.equal((await album('fall')).count, 2);
});

test('only a photo can be deleted or edited, never the files beside the albums', async (t) => {
  const { service, s3 } = await setUp(t);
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
  const { service, json } = await setUp(t);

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
  const { service, published, json } = await setUp(t, { publish });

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
  const { service, published } = await setUp(t, { publish });
  await service.setCover('fall/b.jpg');
  assert.equal((await published()).state, 'failed');

  outcome.error = null;
  await service.publish();

  assert.deepEqual(await published(), { state: 'idle', message: null });
});

test('an earlier publish that fails late does not hide a later one', async (t) => {
  const settle = [];
  const { service } = await setUp(t, { publish: () => new Promise((resolve, reject) => { settle.push({ resolve, reject }); }) });
  await service.publish();
  await service.publish();

  settle[0].reject(new Error('too early'));
  await nextTurn();
  assert.equal((await service.status()).publish.state, 'running');
  settle[1].resolve();
  await nextTurn();
  assert.equal((await service.status()).publish.state, 'idle');
});

test('changes may be unpublished while a publish runs, waits or has failed, and during a whole-album change', async (t) => {
  const { publish, outcome } = failingPublish();
  const { service, stage, hooks, finished, published } = await setUp(t, { publish });
  assert.equal(await service.mayBeUnpublished(), false);

  await service.publish();
  assert.equal(await service.mayBeUnpublished(), true, 'running');
  await published();
  assert.equal(await service.mayBeUnpublished(), true, 'failed');
  outcome.error = null;
  await service.publish();
  await published();
  assert.equal(await service.mayBeUnpublished(), false);

  const { id } = await stage('fall/c.jpg');
  const photos = pause(hooks, 'PutObjectCommand', 'fall/.web/c.jpg');
  const job = await service.startUpload({ album: 'fall', ids: [id] });
  await photos.reached;
  await service.setCover('fall/a.jpg');
  assert.equal(await service.mayBeUnpublished(), true, 'waiting');
  photos.release();
  await finished(job);
  await published();

  const copy = pause(hooks, 'CopyObjectCommand', 'autumn/a.jpg');
  const renaming = service.renameAlbum({ from: 'fall', name: 'Autumn' });
  await copy.reached;
  assert.equal((await service.status()).publish.state, 'idle');
  assert.equal(await service.mayBeUnpublished(), true, 'renaming');
  copy.release();
  await renaming;
});

// ── damage and sign-in ────────────────────────────────────────────────────────

test('a damaged queue stops uploads and leaves staged copies alone', async (t) => {
  const { service, stage, staging, paths, reopen, folders } = await setUp(t);
  const { id } = await stage('fall/c.jpg');
  staging.finish((await stage('fall/d.jpg')).id);
  const before = folders();
  writeFileSync(paths.queue, '[{"key": "fa');
  const naming = (error) => error.status === 500 && error.message.includes(paths.queue);

  for (const attempt of [
    () => stage('fall/e.jpg'),
    () => service.startUpload({ album: 'fall', ids: [id] }),
    () => service.startOriginals(),
    () => service.discardUploads([id]),
    () => service.deletePhoto('fall/a.jpg'),
    () => service.status(),
  ]) await assert.rejects(attempt(), naming);
  const { service: reopened } = await reopen();
  await assert.rejects(reopened.status(), naming);

  assert.deepEqual(folders(), before);
  assert.equal(staging.uploads().length, 1);
  assert.equal(readFileSync(paths.queue, 'utf8'), '[{"key": "fa');
});

test('a full disk is reported by name, with nothing kept', async (t) => {
  const { service, folders, staging } = await setUp(t);
  const stream = Readable.from((async function* chunks() {
    yield Buffer.from('half');
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  }()));

  await assert.rejects(service.stagePhoto({ album: 'fall', filename: 'c.jpg', stream }), refused(507, 'disk-full'));
  assert.deepEqual([folders(), staging.uploads()], [[], []]);
});

test('an expired sign-in maps to 401 and the next call after signing in works', async (t) => {
  let signedIn = false;
  const context = await setUp(t);
  const { deps } = context;
  // A client keeps the sign-in it was made with.
  const createClient = () => (signedIn ? deps.createClient() : { ...deps.createClient(), send: async () => { throw expired(); } });
  await context.service.stop();
  const service = createService({ ...deps, createClient });
  await service.start();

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
  const { service, stage, hooks, finished, published, publishes, queue, folders } = await setUp(t);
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
  const { service, finished } = await setUp(t);
  for (let i = 0; i < 22; i += 1) {
    const { slug } = await service.createAlbum(`Album ${i}`);
    const { id } = await service.stagePhoto({ album: slug, filename: 'a.jpg', stream: Readable.from([IMAGE]) });
    await finished(await service.startUpload({ album: slug, ids: [id] }));
  }

  const { jobs } = await service.status();
  assert.equal(jobs.length, 20);
  assert.equal(jobs.at(-1).album, 'album-21');
});

// Nothing is touched before start(), so this is safe with made-up settings.
test('the live dependencies are all there', (t) => {
  const settings = { PHOTOS_BUCKET: 'bucket', PHOTOS_PUBLIC_URL: 'https://photos.invalid/' };
  const before = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, settings);

  const deps = liveDependencies();
  assert.equal(deps.publicUrl, 'https://photos.invalid');
  createService(deps);
});
