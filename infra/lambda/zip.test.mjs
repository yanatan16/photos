import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { S3Client } from '@aws-sdk/client-s3';
import yauzl from 'yauzl';
import { albumJsonKey, fullKey, zipFingerprint, zipKey } from '../../scripts/clientAlbumFormat.js';
import { createStore, createZipBuilder, handler } from './zip.mjs';

const ID = 'Ab3_-xyz0123456789ABCD';
const OTHER_ID = 'Zz3_-xyz0123456789ABCD';
const NOW = Date.parse('2027-01-02T03:04:05.000Z');
const STARTED_AT = '2027-01-02T03:04:05.000Z';
const MIB = 1024 * 1024;

const ORIGINALS = {
  'a.jpg': Buffer.from('the first original'),
  // Longer than any stream's buffer, so that it arrives in pieces.
  'b.jpg': Buffer.alloc(300_000, 'second'),
  'Zoë 山.jpg': Buffer.from('the third original'),
};

const photo = (filename, fullTag = `"tag of ${filename}"`) => ({
  filename,
  url: `/p/${ID}/full/${filename}`,
  fullSize: ORIGINALS[filename].length,
  fullTag,
});

const PHOTOS = Object.keys(ORIGINALS).map((filename) => photo(filename));
const FINGERPRINT = zipFingerprint(PHOTOS);
const ZIP_KEY = zipKey(ID, FINGERPRINT, 'smith-family');
const REQUEST = { id: ID, fingerprint: FINGERPRINT };
const FEWER_PHOTOS = PHOTOS.slice(1);

const ALBUM = {
  name: 'Smith Family',
  photos: PHOTOS,
  zip: { state: 'building', fingerprint: FINGERPRINT, startedAt: '2027-01-02T03:04:00.000Z', url: null, size: null },
};

const FAILED = { state: 'failed', fingerprint: FINGERPRINT, startedAt: STARTED_AT, url: null, size: null };

const conflict = () => Object.assign(new Error('changed'), { code: 'ECONFLICT' });
const namedError = (name) => Object.assign(new Error(`secret detail about ${ID}`), { name });

// Every call is recorded, and `overrides` replace any of the store's functions.
const setUp = ({ album = ALBUM, zips = {}, overrides = {}, now = NOW } = {}) => {
  const calls = [];
  const state = { album: structuredClone(album), version: 1, zips: new Map(Object.entries(zips)) };
  const edit = (changes) => {
    state.album = { ...state.album, ...structuredClone(changes) };
    state.version += 1;
  };

  const store = {
    loadAlbum: async () => state.album && { album: structuredClone(state.album), etag: `"${state.version}"` },
    saveAlbum: async (id, changed, etag) => {
      if (etag !== `"${state.version}"`) throw conflict();
      edit(changed);
    },
    openOriginal: async (key, tag) => {
      const found = PHOTOS.find(({ filename }) => fullKey(ID, filename) === key);
      assert.equal(tag, found.fullTag);
      return Readable.from([ORIGINALS[found.filename]], { objectMode: false });
    },
    putZip: async (key, stream) => {
      const body = await buffer(stream);
      state.zips.set(key, body);
      return body.length;
    },
    listZips: async () => [...state.zips.keys()],
    remove: async (key) => { state.zips.delete(key); },
  };
  const working = { ...store };
  Object.assign(store, overrides);

  const recording = Object.fromEntries(Object.entries(store).map(([name, call]) => [name, (...args) => {
    calls.push(name);
    return call(...args);
  }]));

  const build = createZipBuilder({ store: recording, now: () => now });
  return {
    build: (request = REQUEST, remaining = 900_000) => build(request, { getRemainingTimeInMillis: () => remaining }),
    calls,
    edit,
    state,
    // The working versions, for overrides that only add to them.
    store: working,
  };
};

const captureErrors = (t) => {
  const log = t.mock.method(console, 'error', () => {});
  return () => log.mock.calls.map((call) => call.arguments);
};

const readZip = async (body) => {
  const zip = await yauzl.fromBufferPromise(body);
  const files = [];
  for await (const entry of zip.eachEntry()) {
    files.push([entry.fileName, entry.compressionMethod, await buffer(await zip.openReadStreamPromise(entry))]);
  }
  return files;
};

// ── a finished zip ────────────────────────────────────────────────────────────

test('the zip holds every original, uncompressed, and the album offers it', async () => {
  const { build, state } = setUp();

  assert.deepEqual(await build(), { state: 'ready' });

  assert.deepEqual([...state.zips.keys()], [ZIP_KEY]);
  const body = state.zips.get(ZIP_KEY);
  assert.deepEqual(
    await readZip(body),
    Object.entries(ORIGINALS).map(([filename, bytes]) => [filename, 0, bytes]),
  );
  assert.deepEqual(state.album, {
    ...ALBUM,
    zip: {
      state: 'ready',
      fingerprint: FINGERPRINT,
      startedAt: STARTED_AT,
      url: `/${ZIP_KEY}`,
      size: body.length,
    },
  });
});

// Both have the same address, so a download that is under way or resumed must not
// notice that another run has replaced the zip.
test('two runs for the same photos give identical bytes', async () => {
  const first = setUp();
  const second = setUp({ now: NOW + 24 * 60 * 60 * 1000 });

  await first.build();
  await second.build();

  assert.deepEqual(first.state.zips.get(ZIP_KEY), second.state.zips.get(ZIP_KEY));
});

test('the store is told the download\'s name and the size of the originals', async () => {
  let options;
  const { build, store } = setUp({
    overrides: {
      putZip: (key, stream, given) => {
        options = given;
        return store.putZip(key, stream);
      },
    },
  });

  await build();

  assert.equal(options.filename, 'smith-family.zip');
  assert.equal(options.totalBytes, Object.values(ORIGINALS).reduce((sum, { length }) => sum + length, 0));
});

test('an album name with no letters to use still gets a zip', async () => {
  const { build, state } = setUp({ album: { ...ALBUM, name: '山' } });

  assert.deepEqual(await build(), { state: 'ready' });
  assert.equal(state.album.zip.url, `/${zipKey(ID, FINGERPRINT, 'photos')}`);
});

test('originals are opened one at a time, each after the last has ended', async () => {
  const events = [];
  const { build, store } = setUp({
    overrides: {
      openOriginal: async (key, tag) => {
        const name = key.split('/').at(-1);
        events.push(`open ${name}`);
        const stream = await store.openOriginal(key, tag);
        return stream.on('end', () => events.push(`end ${name}`));
      },
    },
  });

  await build();

  assert.deepEqual(events, Object.keys(ORIGINALS).flatMap((name) => [`open ${name}`, `end ${name}`]));
});

test('the album\'s older zips are removed once the new one is offered', async () => {
  const older = [zipKey(ID, 'a'.repeat(64), 'smith-family'), zipKey(ID, FINGERPRINT, 'old-name')];
  const removed = [];
  const { build, state, store } = setUp({
    zips: Object.fromEntries(older.map((key) => [key, Buffer.from('old')])),
    overrides: {
      remove: async (key) => {
        assert.equal(state.album.zip.state, 'ready');
        removed.push(key);
        await store.remove(key);
      },
    },
  });

  assert.deepEqual(await build(), { state: 'ready' });
  assert.deepEqual(removed, older);
  assert.deepEqual([...state.zips.keys()], [ZIP_KEY]);
});

test('a newer zip that appears while the new one is recorded is not removed', async () => {
  const newer = zipKey(ID, 'b'.repeat(64), 'smith-family');
  const { build, state, store } = setUp({
    overrides: {
      saveAlbum: async (...args) => {
        await store.saveAlbum(...args);
        state.zips.set(newer, Buffer.from('newer'));
      },
    },
  });

  assert.deepEqual(await build(), { state: 'ready' });
  assert.deepEqual([...state.zips.keys()], [ZIP_KEY, newer]);
});

for (const name of ['listZips', 'remove']) {
  test(`a failing ${name} while tidying up leaves the zip ready`, async (t) => {
    const logged = captureErrors(t);
    const { build, state } = setUp({
      zips: { [zipKey(ID, 'a'.repeat(64), 'old')]: Buffer.from('old') },
      overrides: { [name]: async () => { throw namedError('SlowDown'); } },
    });

    assert.deepEqual(await build(), { state: 'ready' });
    assert.equal(state.album.zip.state, 'ready');
    assert.deepEqual(logged(), [['Zip tidying failed:', 'SlowDown']]);
  });
}

// ── nothing to do ─────────────────────────────────────────────────────────────

test('a request for other photos than the album has now is skipped', async () => {
  const { build, calls, state } = setUp({ album: { ...ALBUM, photos: FEWER_PHOTOS } });

  assert.deepEqual(await build(), { state: 'skipped' });
  assert.deepEqual(calls, ['loadAlbum']);
  assert.deepEqual(state.album, { ...ALBUM, photos: FEWER_PHOTOS });
});

// The fingerprint of such an album is null, which must not match a missing one.
test('an album still waiting for originals is skipped', async () => {
  const photos = [{ ...PHOTOS[0], fullSize: null, fullTag: null }];
  const { build, calls } = setUp({ album: { ...ALBUM, photos } });

  assert.deepEqual(await build({ id: ID, fingerprint: null }), { state: 'skipped' });
  assert.deepEqual(calls, ['loadAlbum']);
});

test('an album that is gone is skipped', async () => {
  const { build, calls, state } = setUp();
  state.album = null;

  assert.deepEqual(await build(), { state: 'skipped' });
  assert.deepEqual(calls, ['loadAlbum']);
});

test('a zip that is already there is not built again', async () => {
  const zip = { ...ALBUM.zip, state: 'ready', url: `/${ZIP_KEY}`, size: 5 };
  const { build, calls } = setUp({ album: { ...ALBUM, zip } });

  assert.deepEqual(await build(), { state: 'ready' });
  assert.deepEqual(calls, ['loadAlbum']);
});

test('an invalid id is refused before anything is loaded', async (t) => {
  const logged = captureErrors(t);
  const { build, calls } = setUp();

  assert.deepEqual(await build({ id: '../album', fingerprint: FINGERPRINT }), { state: 'failed' });
  assert.deepEqual(await build({ fingerprint: FINGERPRINT }), { state: 'failed' });
  assert.deepEqual(calls, []);
  assert.deepEqual(logged(), [['Zip failed:', 'InvalidAlbumId'], ['Zip failed:', 'InvalidAlbumId']]);
});

// ── changes during the build ──────────────────────────────────────────────────

const afterUpload = (change) => {
  const album = setUp({
    overrides: {
      putZip: async (key, stream) => {
        const size = await album.store.putZip(key, stream);
        change(album);
        return size;
      },
    },
  });
  return album;
};

test('photos changed during the build are kept, and the zip is not', async () => {
  const { build, state } = afterUpload(({ edit }) => edit({ photos: FEWER_PHOTOS, zip: null }));

  assert.deepEqual(await build(), { state: 'skipped' });
  assert.deepEqual(state.album, { ...ALBUM, photos: FEWER_PHOTOS, zip: null });
  assert.equal(state.zips.size, 0);
});

test('an album deleted during the build leaves no zip', async () => {
  const { build, state } = afterUpload((album) => { album.state.album = null; });

  assert.deepEqual(await build(), { state: 'skipped' });
  assert.equal(state.zips.size, 0);
});

test('a new name given during the build is kept', async () => {
  const { build, state } = afterUpload(({ edit }) => edit({ name: 'Jones Family' }));

  assert.deepEqual(await build(), { state: 'ready' });
  assert.equal(state.album.name, 'Jones Family');
  assert.equal(state.album.zip.url, `/${ZIP_KEY}`);
  assert.deepEqual([...state.zips.keys()], [ZIP_KEY]);
});

test('a new name saved at the same moment is kept', async () => {
  const album = setUp({
    overrides: {
      saveAlbum: async (...args) => {
        if (album.state.album.name === ALBUM.name) album.edit({ name: 'Jones Family' });
        return album.store.saveAlbum(...args);
      },
    },
  });

  assert.deepEqual(await album.build(), { state: 'ready' });
  assert.equal(album.calls.filter((name) => name === 'saveAlbum').length, 2);
  assert.equal(album.state.album.name, 'Jones Family');
  assert.equal(album.state.album.zip.state, 'ready');
});

test('conflicts that never stop fail the build', async (t) => {
  captureErrors(t);
  const { build, calls } = setUp({ overrides: { saveAlbum: async () => { throw conflict(); } } });

  assert.deepEqual(await build(), { state: 'failed' });
  // Five for the finished zip, five for the failure.
  assert.equal(calls.filter((name) => name === 'saveAlbum').length, 10);
});

// S3 can store the change and lose the reply.
test('a save that worked but reported an error still counts', async (t) => {
  captureErrors(t);
  const { build, state, store } = setUp({
    zips: { [zipKey(ID, 'a'.repeat(64), 'old')]: Buffer.from('old') },
    overrides: {
      saveAlbum: async (...args) => {
        await store.saveAlbum(...args);
        throw namedError('TimeoutError');
      },
    },
  });

  assert.deepEqual(await build(), { state: 'ready' });
  assert.equal(state.album.zip.state, 'ready');
  assert.deepEqual([...state.zips.keys()], [ZIP_KEY]);
});

// ── failures ──────────────────────────────────────────────────────────────────

const breaksHalfway = () => Readable.from((async function* () {
  yield Buffer.from('half');
  throw namedError('ECONNRESET');
}()), { objectMode: false });

const closesEarly = () => {
  const stream = new PassThrough();
  stream.write('half');
  setImmediate(() => stream.destroy());
  return stream;
};

const UNREADABLE = {
  'cannot be opened': [async () => { throw namedError('PreconditionFailed'); }, 'PreconditionFailed'],
  'breaks halfway': [async () => breaksHalfway(), 'ECONNRESET'],
  'closes early without an error': [async () => closesEarly(), 'Error'],
  'has the wrong size': [async () => Readable.from([Buffer.from('short')], { objectMode: false }), 'Error'],
};

for (const [problem, [openOriginal, errorName]] of Object.entries(UNREADABLE)) {
  test(`an original that ${problem} fails the zip`, { timeout: 5000 }, async (t) => {
    const logged = captureErrors(t);
    const { build, state } = setUp({ overrides: { openOriginal } });

    assert.deepEqual(await build(), { state: 'failed' });
    assert.deepEqual(state.album, { ...ALBUM, zip: FAILED });
    assert.equal(state.zips.size, 0);
    // The name only: messages can carry the album id or a filename.
    assert.deepEqual(logged(), [['Zip failed:', errorName]]);
  });
}

test('a failed run leaves the zip that another run for the same photos has recorded', async (t) => {
  captureErrors(t);
  let opened = 0;
  const { build, state, store } = setUp({
    overrides: {
      openOriginal: async (...args) => {
        opened += 1;
        if (opened === 1) throw namedError('ECONNRESET');
        return store.openOriginal(...args);
      },
      saveAlbum: async (id, album, etag) => {
        await store.saveAlbum(id, album, etag);
        if (album.zip.state === 'failed') assert.deepEqual(await build(), { state: 'ready' });
      },
    },
  });

  assert.deepEqual(await build(), { state: 'failed' });
  assert.equal(state.album.zip.state, 'ready');
  assert.deepEqual([...state.zips.keys()], [ZIP_KEY]);
});

test('a failure is not recorded over photos that have changed', async (t) => {
  captureErrors(t);
  const { build, edit, state } = setUp({
    overrides: {
      openOriginal: async () => {
        edit({ photos: FEWER_PHOTOS, zip: null });
        throw namedError('PreconditionFailed');
      },
    },
  });

  assert.deepEqual(await build(), { state: 'failed' });
  assert.deepEqual(state.album, { ...ALBUM, photos: FEWER_PHOTOS, zip: null });
  assert.equal(state.zips.size, 0);
});

test('a failed upload fails the zip and closes the original being read', { timeout: 5000 }, async (t) => {
  const logged = captureErrors(t);
  const original = new PassThrough();
  const { build, state } = setUp({
    overrides: {
      openOriginal: async () => original,
      putZip: async (key, stream) => {
        await stream[Symbol.asyncIterator]().next();
        throw namedError('AccessDenied');
      },
    },
  });

  assert.deepEqual(await build(), { state: 'failed' });
  assert.deepEqual(state.album.zip, FAILED);
  assert.equal(original.destroyed, true);
  assert.deepEqual(logged(), [['Zip failed:', 'AccessDenied']]);
});

test('with under 30 seconds left the upload is aborted and the zip fails', { timeout: 5000 }, async (t) => {
  const logged = captureErrors(t);
  const original = new PassThrough();
  let signal;
  const { build, state, store } = setUp({
    overrides: {
      openOriginal: async () => original,
      putZip: (key, stream, options) => {
        ({ signal } = options);
        return store.putZip(key, stream);
      },
    },
  });

  const building = build(REQUEST, 30_200);
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(signal.aborted, false);

  assert.deepEqual(await building, { state: 'failed' });
  assert.equal(signal.aborted, true);
  assert.equal(original.destroyed, true);
  assert.deepEqual(state.album.zip, FAILED);
  assert.equal(state.zips.size, 0);
  assert.deepEqual(logged(), [['Zip failed:', 'OutOfTime']]);
});

test('an original that opens after the build has stopped is closed', { timeout: 5000 }, async (t) => {
  captureErrors(t);
  const original = new PassThrough();
  let open;
  const { build } = setUp({
    overrides: { openOriginal: () => new Promise((resolve) => { open = resolve; }) },
  });

  assert.deepEqual(await build(REQUEST, 1000), { state: 'failed' });
  open(original);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(original.destroyed, true);
});

test('a failure that cannot be recorded is still reported', async (t) => {
  const logged = captureErrors(t);
  const { build } = setUp({ overrides: { loadAlbum: async () => { throw namedError('SlowDown'); } } });

  assert.deepEqual(await build(), { state: 'failed' });
  assert.deepEqual(logged(), [['Zip failed:', 'SlowDown'], ['Zip failure not recorded:', 'SlowDown']]);
});

// ── S3 ────────────────────────────────────────────────────────────────────────

// A real client, because Upload reads its configuration, that sends nothing.
const fakeS3 = (reply) => {
  const s3 = new S3Client({ region: 'us-east-1', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } });
  const sent = [];
  s3.send = async ({ constructor, input }, options) => {
    sent.push([constructor.name, input]);
    return reply(constructor.name, input, options);
  };
  return { sent, store: createStore({ s3, bucket: 'bucket' }) };
};

const awsError = (name, status) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
const throws = (error) => () => { throw error; };

test('loadAlbum gives the album and its tag', async () => {
  const { sent, store } = fakeS3(() => ({
    Body: { transformToString: async () => JSON.stringify(ALBUM) },
    ETag: '"tag"',
  }));

  assert.deepEqual(await store.loadAlbum(ID), { album: ALBUM, etag: '"tag"' });
  assert.deepEqual(sent, [['GetObjectCommand', { Bucket: 'bucket', Key: albumJsonKey(ID) }]]);
});

test('loadAlbum gives null only when there is no such album', async () => {
  assert.equal(await fakeS3(throws(awsError('NoSuchKey', 404))).store.loadAlbum(ID), null);
  await assert.rejects(fakeS3(throws(awsError('AccessDenied', 403))).store.loadAlbum(ID), /AccessDenied/);
});

test('saveAlbum replaces only the version that was loaded', async () => {
  const { sent, store } = fakeS3(() => ({}));

  await store.saveAlbum(ID, ALBUM, '"tag"');

  const [[command, { Body, ...input }]] = sent;
  assert.equal(command, 'PutObjectCommand');
  assert.deepEqual(JSON.parse(Body), ALBUM);
  assert.deepEqual(input, {
    Bucket: 'bucket',
    Key: albumJsonKey(ID),
    ContentType: 'application/json',
    CacheControl: 'no-store',
    IfMatch: '"tag"',
  });
});

test('saveAlbum tells a conflict from other errors', async () => {
  const save = (status) => fakeS3(throws(awsError('Refused', status))).store.saveAlbum(ID, ALBUM, '"tag"');

  await assert.rejects(save(412), { code: 'ECONFLICT' });
  await assert.rejects(save(409), { code: 'ECONFLICT' });
  await assert.rejects(save(403), { name: 'Refused' });
});

test('openOriginal reads only the version in the fingerprint', async () => {
  const body = Readable.from(['x']);
  const { sent, store } = fakeS3(() => ({ Body: body }));

  assert.equal(await store.openOriginal(fullKey(ID, 'a.jpg'), '"tag"'), body);
  assert.deepEqual(sent, [['GetObjectCommand', { Bucket: 'bucket', Key: fullKey(ID, 'a.jpg'), IfMatch: '"tag"' }]]);
});

const uploadReply = (name) => ({
  CreateMultipartUploadCommand: { UploadId: 'upload' },
  UploadPartCommand: { ETag: '"part"' },
}[name] ?? {});

const upload = (store, stream, options = {}) => store.putZip(ZIP_KEY, stream, {
  filename: 'smith-family.zip',
  totalBytes: 1,
  signal: new AbortController().signal,
  ...options,
});

const bytes = (length) => Readable.from([Buffer.alloc(length)], { objectMode: false });

test('putZip stores a small zip as a download', async () => {
  const { sent, store } = fakeS3(uploadReply);

  assert.equal(await upload(store, bytes(1000)), 1000);

  const [[command, { Body, ...input }]] = sent;
  assert.equal(sent.length, 1);
  assert.equal(command, 'PutObjectCommand');
  assert.equal(Body.length, 1000);
  assert.deepEqual(input, {
    Bucket: 'bucket',
    Key: ZIP_KEY,
    ContentType: 'application/zip',
    ContentDisposition: 'attachment; filename="smith-family.zip"',
  });
});

test('putZip sends a large zip in parts and gives its whole size', async () => {
  const { sent, store } = fakeS3(uploadReply);

  assert.equal(await upload(store, bytes(40 * MIB)), 40 * MIB);

  const [, created] = sent.find(([name]) => name === 'CreateMultipartUploadCommand');
  assert.equal(created.ContentType, 'application/zip');
  assert.equal(created.ContentDisposition, 'attachment; filename="smith-family.zip"');
  const parts = sent.filter(([name]) => name === 'UploadPartCommand');
  assert.deepEqual(parts.map(([, { Body }]) => Body.length), [16 * MIB, 16 * MIB, 8 * MIB]);
});

// S3 takes 10,000 parts at most.
test('putZip uses larger parts for a very large album', async () => {
  const { sent, store } = fakeS3(uploadReply);

  await upload(store, bytes(20 * MIB), { totalBytes: 9000 * 17 * MIB + 1 });

  const parts = sent.filter(([name]) => name === 'UploadPartCommand');
  assert.deepEqual(parts.map(([, { Body }]) => Body.length), [17 * MIB + 1, 3 * MIB - 1]);
});

test('putZip keeps a strange filename inside its quotes', async () => {
  const { sent, store } = fakeS3(uploadReply);

  await upload(store, bytes(1), { filename: 'jon\'s "山"\r\n\\.zip' });

  assert.equal(sent[0][1].ContentDisposition, 'attachment; filename="jon\'s ______.zip"');
});

test('aborting putZip ends the requests under way and the upload in S3', { timeout: 5000 }, async () => {
  const stopping = new AbortController();
  const { sent, store } = fakeS3((name, input, options) => {
    if (name !== 'UploadPartCommand') return uploadReply(name);
    setImmediate(() => stopping.abort());
    return new Promise((resolve, reject) => {
      options.abortSignal.addEventListener('abort', () => reject(awsError('AbortError')));
    });
  });

  await assert.rejects(upload(store, bytes(40 * MIB), { signal: stopping.signal }), { name: 'AbortError' });

  const [last, input] = sent.at(-1);
  assert.equal(last, 'AbortMultipartUploadCommand');
  assert.equal(input.UploadId, 'upload');
  assert.equal(sent.some(([name]) => name === 'CompleteMultipartUploadCommand'), false);
});

test('a broken stream fails putZip and ends the upload in S3', { timeout: 5000 }, async () => {
  const { sent, store } = fakeS3(uploadReply);
  const stream = Readable.from((async function* () {
    yield Buffer.alloc(20 * MIB);
    throw namedError('ECONNRESET');
  }()), { objectMode: false });

  await assert.rejects(upload(store, stream), { name: 'ECONNRESET' });
  assert.equal(sent.at(-1)[0], 'AbortMultipartUploadCommand');
});

test('an original that breaks partway through a multipart upload leaves no zip', { timeout: 5000 }, async (t) => {
  captureErrors(t);
  const photos = [{ ...PHOTOS[0], fullSize: 40 * MIB }];
  const zip = { ...ALBUM.zip, fingerprint: zipFingerprint(photos) };
  let album = { ...ALBUM, photos, zip };
  let partSent;
  const firstPart = new Promise((resolve) => { partSent = resolve; });
  const { sent, store } = fakeS3((name, { Key, Body }) => {
    if (name === 'GetObjectCommand' && Key === albumJsonKey(ID)) {
      return { Body: { transformToString: async () => JSON.stringify(album) }, ETag: '"tag"' };
    }
    if (name === 'GetObjectCommand') {
      return {
        Body: Readable.from((async function* () {
          yield Buffer.alloc(20 * MIB);
          await firstPart;
          throw namedError('ECONNRESET');
        }()), { objectMode: false }),
      };
    }
    if (name === 'UploadPartCommand') partSent();
    if (name === 'PutObjectCommand' && Key === albumJsonKey(ID)) album = JSON.parse(Body);
    return uploadReply(name);
  });
  const build = createZipBuilder({ store, now: () => NOW });

  assert.deepEqual(
    await build({ id: ID, fingerprint: zip.fingerprint }, { getRemainingTimeInMillis: () => 900_000 }),
    { state: 'failed' },
  );

  const names = sent.map(([name]) => name);
  assert.ok(names.includes('UploadPartCommand'));
  assert.equal(sent.find(([name]) => name === 'AbortMultipartUploadCommand')?.[1].UploadId, 'upload');
  assert.equal(names.includes('CompleteMultipartUploadCommand'), false);
  assert.deepEqual(
    sent.filter(([name]) => name === 'PutObjectCommand').map(([, { Key }]) => Key),
    [albumJsonKey(ID)],
  );
  assert.deepEqual(album.zip, { ...FAILED, fingerprint: zip.fingerprint });
});

test('listZips reads every page and leaves out everything but zips', async () => {
  const other = zipKey(ID, 'a'.repeat(64), 'older');
  const pages = {
    first: {
      Contents: [{ Key: fullKey(ID, 'a.jpg') }, { Key: fullKey(ID, 'not-ours.zip') }, { Key: ZIP_KEY }],
      IsTruncated: true,
      NextContinuationToken: 'second',
    },
    second: { Contents: [{ Key: other }, { Key: `p/${ID}/full/one/two/three.zip` }, { Key: `${other}.jpg` }] },
  };
  const { sent, store } = fakeS3((name, { ContinuationToken = 'first' }) => pages[ContinuationToken]);

  assert.deepEqual(await store.listZips(ID), [ZIP_KEY, other]);
  assert.deepEqual(sent.map(([name, { Bucket, Prefix }]) => [name, Bucket, Prefix]), [
    ['ListObjectsV2Command', 'bucket', `p/${ID}/full/`],
    ['ListObjectsV2Command', 'bucket', `p/${ID}/full/`],
  ]);
});

test('listZips of an empty folder is empty', async () => {
  assert.deepEqual(await fakeS3(() => ({})).store.listZips(OTHER_ID), []);
});

test('remove deletes one key', async () => {
  const { sent, store } = fakeS3(() => ({}));

  await store.remove(ZIP_KEY);

  assert.deepEqual(sent, [['DeleteObjectCommand', { Bucket: 'bucket', Key: ZIP_KEY }]]);
});

// An invalid id is refused before anything is sent to AWS.
test('the handler answers with its real dependencies in place', async (t) => {
  captureErrors(t);
  const context = { getRemainingTimeInMillis: () => 900_000 };

  assert.deepEqual(await handler({ id: '../album', fingerprint: FINGERPRINT }, context), { state: 'failed' });
});
