import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
  createPublisher,
  createFileLock,
  createS3Documents,
  loadAlbumList,
  publishAfterChange,
} from './publishList.js';

const PUBLIC = 'https://cdn.test';

const photo = (name) => ({ url: `${PUBLIC}/italy/${name}`, filename: name, thumbnail: `${PUBLIC}/t/${name}` });
const album = (...photos) => ({ id: 'italy', name: 'Italy', cover: photos[0].thumbnail, photos });
const listOf = (...names) => ({ albums: [album(...names.map(photo))], favorites: [photo(names[0])] });

const missing = () => Object.assign(new Error('missing'), { name: 'NoSuchKey' });

// An S3 client holding objects in memory and recording every write.
const fakeS3 = (stored = {}, { failGet, keys = [] } = {}) => {
  const puts = [];
  const objects = new Map(Object.entries(stored));
  return {
    puts,
    send: async ({ constructor, input }) => {
      if (constructor.name === 'ListObjectsV2Command') return { Contents: keys.map(Key => ({ Key })) };
      if (constructor.name === 'PutObjectCommand') {
        puts.push(input);
        objects.set(input.Key, input.Body);
        return {};
      }
      if (input.Key === failGet) throw new Error('socket hang up');
      if (!objects.has(input.Key)) throw missing();
      return { Body: { transformToString: async () => objects.get(input.Key) } };
    },
  };
};

const setup = ({ load = async () => listOf('a.jpg'), client = fakeS3(), syncBlog, lock } = {}) => {
  const synced = [];
  const released = [];
  const publish = createPublisher({
    load,
    ...createS3Documents({ client, bucketName: 'bucket' }),
    syncBlog: syncBlog ?? (async () => { synced.push(true); }),
    lock: lock ?? (async () => () => { released.push(true); }),
  });
  return { publish, client, synced, released };
};

test('writes data/photos.json, then albums.json, both with Cache-Control no-cache', async () => {
  const { publish, client } = setup();

  assert.deepEqual(await publish(), { albums: 1, favorites: 1, host: 'cdn.test' });

  assert.deepEqual(client.puts.map(put => put.Key), ['data/photos.json', 'albums.json']);
  for (const put of client.puts) {
    assert.equal(put.CacheControl, 'no-cache');
    assert.equal(put.ContentType, 'application/json');
    assert.equal(put.Bucket, 'bucket');
  }
  assert.deepEqual(JSON.parse(client.puts[0].Body), listOf('a.jpg'));
  assert.deepEqual(JSON.parse(client.puts[1].Body), {
    albums: [{ id: 'italy', name: 'Italy', count: 1, cover: `${PUBLIC}/t/a.jpg` }],
  });
});

test('syncs the blog only when albums.json changed', async () => {
  let names = ['a.jpg'];
  const { publish, synced } = setup({ load: async () => listOf(...names) });

  await publish();
  assert.equal(synced.length, 1, 'the first publish has nothing to match');

  await publish();
  assert.equal(synced.length, 1, 'an identical list is no change');

  names = ['a.jpg', 'b.jpg'];
  await publish();
  assert.equal(synced.length, 2);
});

test('a blog sync failure warns but the publish succeeds', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { publish } = setup({ syncBlog: async () => { throw new Error('gh is not authenticated'); } });

  assert.deepEqual(await publish(), { albums: 1, favorites: 1, host: 'cdn.test' });

  assert.match(warn.mock.calls[0].arguments[0], /gh is not authenticated/);
});

test('refuses to publish an empty album list', async () => {
  const { publish, client, synced } = setup({ load: async () => ({ albums: [], favorites: [] }) });

  await assert.rejects(publish(), /no albums/);

  assert.deepEqual(client.puts, []);
  assert.equal(synced.length, 0);
});

test('writes nothing when loading fails', async () => {
  const { publish, client } = setup({ load: async () => { throw new Error('socket hang up'); } });

  await assert.rejects(publish(), /socket hang up/);

  assert.deepEqual(client.puts, []);
});

test('writes nothing when the live albums.json cannot be read', async () => {
  const { publish, client } = setup({ client: fakeS3({}, { failGet: 'albums.json' }) });

  await assert.rejects(publish(), /socket hang up/);

  assert.deepEqual(client.puts, []);
});

// A load that stays pending until released, and that notices overlaps.
const gatedLoad = () => {
  const gates = [];
  const state = { calls: 0, active: 0, overlapped: false };
  const load = () => {
    state.calls += 1;
    state.overlapped ||= state.active > 0;
    state.active += 1;
    return new Promise((resolve, reject) => {
      gates.push({
        succeed: () => { state.active -= 1; resolve(listOf('a.jpg')); },
        fail: () => { state.active -= 1; reject(new Error('socket hang up')); },
      });
    });
  };
  return { load, gates, state };
};

const tick = () => new Promise(resolve => setImmediate(resolve));

test('calls made during a publish share one follow-up publish', async () => {
  const { load, gates, state } = gatedLoad();
  const { publish } = setup({ load });

  const first = publish();
  await tick();
  const later = [publish(), publish(), publish()];
  await tick();
  assert.equal(state.calls, 1);

  gates[0].succeed();
  await first;
  // Arrives after the first run ends but possibly before the follow-up starts.
  later.push(publish());
  await tick();
  gates[1].succeed();
  await tick();
  // Releases a third run if one wrongly started, so that the assertion below
  // fails instead of the test hanging.
  gates[2]?.succeed();
  await Promise.all(later);

  assert.equal(state.calls, 2);
  assert.equal(state.overlapped, false);
});

test('every caller waiting on a failed publish sees it, and the next call works', async () => {
  const { load, gates } = gatedLoad();
  const { publish } = setup({ load });

  const first = assert.rejects(publish(), /socket hang up/);
  await tick();
  const followers = [publish(), publish()].map(call => assert.rejects(call, /socket hang up/));

  gates[0].fail();
  await first;
  await tick();
  gates[1].fail();
  await Promise.all(followers);

  const next = publish();
  await tick();
  gates[2].succeed();
  assert.deepEqual(await next, { albums: 1, favorites: 1, host: 'cdn.test' });
});

test('releases the lock when a publish fails', async () => {
  const { publish, released } = setup({ load: async () => { throw new Error('socket hang up'); } });

  await assert.rejects(publish());

  assert.equal(released.length, 1);
});

// ── file lock ─────────────────────────────────────────────────────────────────

const lockFile = (t) => {
  const dir = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), '.lock-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, '.publish.lock');
};

test('the lock file holds the process ID and is removed on release', async (t) => {
  const path = lockFile(t);
  const release = await createFileLock({ path })();

  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
  release();
  assert.equal(existsSync(path), false);
});

test('the lock waits for a live holder, then gives up', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '4242');
  const lock = createFileLock({ path, timeoutMs: 20, pollMs: 5, isAlive: () => true });

  await assert.rejects(lock(), /4242/);
  assert.equal(readFileSync(path, 'utf8'), '4242');
});

test('the lock is acquired once a live holder lets go', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '4242');
  setTimeout(() => rmSync(path), 15);

  await createFileLock({ path, pollMs: 5, isAlive: () => true })();

  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
});

test('the lock is taken over from a process that is no longer running', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '4242');

  await createFileLock({ path, timeoutMs: 20, isAlive: () => false })();

  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
});

// ── loadAlbumList ─────────────────────────────────────────────────────────────

const load = (client) => loadAlbumList({ client, bucketName: 'bucket', publicUrl: PUBLIC });

test('loadAlbumList reads the listing and the stored metadata', async () => {
  const client = fakeS3({
    'favorites.json': '["italy/a.jpg"]',
    'album-covers.json': '{"italy":"b.jpg"}',
  }, { keys: ['italy/a.jpg', 'italy/b.jpg'] });

  const { albums, favorites } = await load(client);

  assert.equal(albums[0].cover, `${PUBLIC}/italy/b.jpg`);
  assert.equal(favorites.length, 1);
});

for (const key of ['exif-cache.json', 'album-covers.json', 'favorites.json', 'lens-overrides.json']) {
  test(`loadAlbumList fails rather than go without ${key}`, async () => {
    const client = fakeS3({}, { failGet: key, keys: ['italy/a.jpg'] });

    await assert.rejects(load(client), /socket hang up/);
  });
}

// ── publishAfterChange ────────────────────────────────────────────────────────

const keepExitCode = (t) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
};

test('publishAfterChange says a failed publish left the change not live', async (t) => {
  keepExitCode(t);
  const error = t.mock.method(console, 'error', () => {});

  assert.equal(await publishAfterChange(async () => { throw new Error('socket hang up'); }), false);

  const message = error.mock.calls[0].arguments[0];
  assert.match(message, /saved, but it is not live yet/);
  assert.match(message, /socket hang up/);
  assert.match(message, /npm run publish/);
  assert.equal(process.exitCode, 1);
});

test('publishAfterChange reports the counts and where the images are', async (t) => {
  const log = t.mock.method(console, 'log', () => {});

  assert.equal(await publishAfterChange(async () => ({ albums: 2, favorites: 3, host: 'cdn.test' })), true);

  assert.match(log.mock.calls[0].arguments[0], /2 album\(s\), 3 favorite\(s\).*cdn\.test/);
});
