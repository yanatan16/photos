import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'stream';
import { processPhotos } from './process.js';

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

  const calls = { publishes: 0 };
  const run = () => processPhotos({
    client: bucket,
    bucketName: 'bucket',
    publish: async () => { calls.publishes += 1; return published; },
    stream: new Writable({ write: (chunk, encoding, done) => done() }),
    retry: { attempts: 2, baseDelayMs: 0 },
    ...options,
  });
  return { run, calls, output: () => lines.join('\n') };
};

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
