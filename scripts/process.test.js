import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { Writable } from 'stream';
import { processPhotos } from './process.js';
import { createFakeS3 } from './testing/fakeS3.js';
import { noLock, tempDir } from './testing/tempDir.js';

const CACHE_KEY = 'exif-cache.json';

// A bucket holding `photos`, each with both small sizes unless listed in
// `unprocessed`. Reading a key in `failing` never works.
const fakeBucket = ({ photos, unprocessed = [], cache = {}, failing = [] }) => {
  const saved = [];
  const keys = photos.flatMap((name) => [
    `italy/${name}`,
    ...(unprocessed.includes(name) ? [] : [`italy/.thumbnails/${name}`, `italy/.web/${name}`]),
  ]);

  return {
    saved,
    send: async ({ constructor, input }) => {
      switch (constructor.name) {
        case 'ListObjectsV2Command':
          return { Contents: keys.map(Key => ({ Key, Size: 5 })) };
        case 'GetObjectCommand': {
          if (failing.includes(input.Key)) throw new Error('socket hang up');
          const body = input.Key === CACHE_KEY ? JSON.stringify(cache) : 'photo';
          return {
            Body: {
              transformToString: async () => body,
              async* [Symbol.asyncIterator]() { yield Buffer.from(body); },
            },
          };
        }
        case 'PutObjectCommand':
          if (input.Key === CACHE_KEY) saved.push(JSON.parse(input.Body));
          return {};
        default:
          throw new Error(`unexpected ${constructor.name}`);
      }
    },
  };
};

const setup = (t, bucket, { published = true, ...options } = {}) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });

  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'error', (line) => lines.push(line));

  const recordPath = join(tempDir(t), 'rename.json');
  const calls = { publishes: 0 };
  const run = () => processPhotos({
    client: bucket,
    bucketName: 'bucket',
    publish: async () => { calls.publishes += 1; return published; },
    stream: new Writable({ write: (chunk, encoding, done) => done() }),
    retry: { attempts: 2, baseDelayMs: 0 },
    lock: noLock,
    recordPath,
    ...options,
  });
  return { run, calls, recordPath, output: () => lines.join('\n') };
};

test('does nothing while an album rename is unfinished', async (t) => {
  const client = { send: async () => assert.fail('no request expected') };
  const { run, calls, recordPath } = setup(t, client);
  writeFileSync(recordPath, '{"from":"italy","to":"rome"}');

  await assert.rejects(run(), /"italy" to "rome".*Finish/s);
  assert.equal(calls.publishes, 0);
});

test('publishes once every photo has its camera details', async (t) => {
  const bucket = fakeBucket({ photos: ['a.jpg', 'b.jpg'], cache: { 'italy/a.jpg': { camera: 'X' } } });
  const { run, calls, output } = setup(t, bucket);
  const before = process.exitCode;

  await run();

  assert.deepEqual(bucket.saved.at(-1), { 'italy/a.jpg': { camera: 'X' }, 'italy/b.jpg': {} });
  assert.equal(calls.publishes, 1);
  assert.equal(process.exitCode, before);
  assert.match(output(), /All done!/);
});

test('a failed extraction holds the publish and is not cached', async (t) => {
  const bucket = fakeBucket({ photos: ['a.jpg', 'b.jpg'], failing: ['italy/b.jpg'] });
  const { run, calls, output } = setup(t, bucket);

  await run();

  assert.deepEqual(bucket.saved.at(-1), { 'italy/a.jpg': {} });
  assert.equal(calls.publishes, 0);
  assert.equal(process.exitCode, 1);
  assert.match(output(), /italy\/b\.jpg: socket hang up/);
  assert.match(output(), /Not publishing: 1 photo\(s\) failed EXIF.*\n.*npm run process.*just the failures/);
  assert.doesNotMatch(output(), /All done/);
});

test('a failed image holds the publish', async (t) => {
  // Its camera details are cached, so only the resize reads it.
  const bucket = fakeBucket({
    photos: ['a.jpg'], unprocessed: ['a.jpg'], cache: { 'italy/a.jpg': {} }, failing: ['italy/a.jpg'],
  });
  const { run, calls, output } = setup(t, bucket);

  await run();

  assert.equal(calls.publishes, 0);
  assert.equal(process.exitCode, 1);
  assert.match(output(), /Not publishing: .*1 failed image processing/);
  assert.doesNotMatch(output(), /All done/);
});

test('--force keeps the old entry of a photo that fails, and says how to retry it', async (t) => {
  const bucket = fakeBucket({
    photos: ['a.jpg', 'b.jpg'],
    cache: { 'italy/a.jpg': { camera: 'Old A' }, 'italy/b.jpg': { camera: 'Old B' } },
    failing: ['italy/b.jpg'],
  });
  const { run, calls, output } = setup(t, bucket, { force: true });

  await run();

  assert.deepEqual(bucket.saved.at(-1), { 'italy/a.jpg': {}, 'italy/b.jpg': { camera: 'Old B' } });
  assert.equal(calls.publishes, 0);
  assert.equal(process.exitCode, 1);
  // Without --force, a photo that kept its entry would be skipped.
  assert.match(output(), /npm run process -- --force/);
});

for (const force of [false, true]) {
  test(`a cache that cannot be read stops the run before any save (force: ${force})`, async (t) => {
    const bucket = fakeBucket({ photos: ['a.jpg'], failing: [CACHE_KEY] });
    const { run, calls } = setup(t, bucket, { force });

    await assert.rejects(run(), /socket hang up/);

    assert.deepEqual(bucket.saved, []);
    assert.equal(calls.publishes, 0);
  });
}

test('a failed publish is not reported as done', async (t) => {
  const { run, calls, output } = setup(t, fakeBucket({ photos: ['a.jpg'] }), { published: false });

  await run();

  assert.equal(calls.publishes, 1);
  assert.doesNotMatch(output(), /All done/);
});

// Another program edits the cache while this run is reading photos.
for (const force of [false, true]) {
  test(`saving keeps what others wrote during the run (force: ${force})`, async (t) => {
    const names = Array.from({ length: 12 }, (_, i) => `italy/${String(i).padStart(2, '0')}.jpg`);
    const s3 = createFakeS3(Object.fromEntries(names.flatMap((key) => [
      [key, 'photo'],
      [key.replace('/', '/.thumbnails/'), 'photo'],
      [key.replace('/', '/.web/'), 'photo'],
    ]).concat([[CACHE_KEY, '{"japan/a.jpg":{"camera":"Before"}}']])));
    const cache = () => JSON.parse(s3.objects.get(CACHE_KEY).toString());
    const client = {
      send: async (command) => {
        // The last photo is read after the others' entries have been loaded.
        if (command.input.Key === names.at(-1) && command.constructor.name === 'GetObjectCommand') {
          s3.objects.set(CACHE_KEY, Buffer.from(JSON.stringify({
            ...cache(), 'japan/a.jpg': { camera: 'During' }, 'japan/b.jpg': {},
          })));
        }
        return s3.client.send(command);
      },
    };
    const { run } = setup(t, client, { force, concurrency: 1 });

    await run();

    assert.deepEqual(cache(), {
      'japan/a.jpg': { camera: 'During' },
      'japan/b.jpg': {},
      ...Object.fromEntries(names.map(key => [key, {}])),
    });
  });
}

// Twenty-five photos make two periodic saves before the final one. The first
// `failures` writes of the cache fail; each save makes two attempts.
const setupFailingSaves = (t, { count, failures }) => {
  const names = Array.from({ length: count }, (_, i) => `italy/${String(i).padStart(2, '0')}.jpg`);
  const s3 = createFakeS3(Object.fromEntries(names.flatMap((key) => [
    [key, 'photo'],
    [key.replace('/', '/.thumbnails/'), 'photo'],
    [key.replace('/', '/.web/'), 'photo'],
  ])));
  let attempts = 0;
  const client = {
    send: async (command) => {
      if (command.constructor.name === 'PutObjectCommand' && command.input.Key === CACHE_KEY) {
        attempts += 1;
        if (attempts <= failures) throw new Error('socket hang up');
      }
      return s3.client.send(command);
    },
  };
  const warn = t.mock.method(console, 'warn', () => {});
  return { ...setup(t, client, { concurrency: 1 }), s3, names, warn, attempts: () => attempts };
};

test('entries from a failed periodic save are saved at the end', async (t) => {
  const { run, s3, names } = setupFailingSaves(t, { count: 12, failures: 2 });

  await run();

  assert.deepEqual(Object.keys(JSON.parse(s3.objects.get(CACHE_KEY).toString())).sort(), names);
});

test('after a periodic save fails, only the final save tries again, with one warning', async (t) => {
  const { run, calls, warn, attempts } = setupFailingSaves(t, { count: 25, failures: Infinity });

  await assert.rejects(run(), /socket hang up/);

  assert.equal(attempts(), 4);
  assert.equal(warn.mock.calls.length, 1);
  assert.match(warn.mock.calls[0].arguments[0], /socket hang up/);
  assert.equal(calls.publishes, 0);
});
