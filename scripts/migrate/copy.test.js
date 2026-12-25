import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'stream';
import { migrate } from './copy.js';

const EARLY = new Date('2026-01-01T00:00:00Z');
const LATE = new Date('2026-06-01T00:00:00Z');

// A bucket in memory behind the S3 client interface lib-storage needs.
// `truncate` maps a key to how many of its next reads stop short.
const fakeBucket = (initial = {}, { modified = EARLY, truncate = {}, failPut = [] } = {}) => {
  const objects = new Map(Object.entries(initial).map(([key, body]) => [
    key, { body: Buffer.from(body), type: 'image/jpeg', modified },
  ]));
  const commands = [];
  const parts = new Map();

  const send = async ({ constructor, input }) => {
    const name = constructor.name.replace(/Command$/, '');
    commands.push({ name, key: input.Key });
    const store = (body) => objects.set(input.Key, { body, type: input.ContentType, modified: LATE });

    switch (name) {
      case 'ListObjectsV2':
        return {
          Contents: [...objects].map(([Key, o]) => ({ Key, Size: o.body.length, LastModified: o.modified, ETag: o.etag })),
        };
      case 'HeadObject':
        return { ContentType: objects.get(input.Key).type };
      case 'GetObject': {
        let { body } = objects.get(input.Key);
        if (truncate[input.Key] > 0) {
          truncate[input.Key] -= 1;
          // Ends cleanly, as a stream does that gives no sign of being short.
          body = body.subarray(0, body.length - 1);
        }
        return { Body: Readable.from([body]) };
      }
      case 'PutObject':
        if (failPut.includes(input.Key)) throw new Error('access denied');
        store(Buffer.from(input.Body));
        return {};
      case 'CreateMultipartUpload':
        parts.set(input.Key, { type: input.ContentType, chunks: [] });
        return { UploadId: input.Key };
      case 'UploadPart':
        parts.get(input.Key).chunks[input.PartNumber - 1] = Buffer.from(input.Body);
        return { ETag: 'etag' };
      case 'CompleteMultipartUpload': {
        const upload = parts.get(input.Key);
        objects.set(input.Key, { body: Buffer.concat(upload.chunks), type: upload.type, modified: LATE });
        return {};
      }
      case 'AbortMultipartUpload':
        return {};
      case 'DeleteObject':
        objects.delete(input.Key);
        return {};
      default:
        throw new Error(`unexpected ${name}`);
    }
  };

  return {
    objects,
    commands,
    send,
    config: {
      requestHandler: {},
      endpoint: async () => ({ protocol: 'https:', hostname: 's3.test', path: '/' }),
      requestChecksumCalculation: async () => 'WHEN_REQUIRED',
    },
  };
};

const run = async (source, dest, options = {}) => {
  const lines = [];
  const ok = await migrate({
    source: { client: source, bucketName: 'r2' },
    dest: { client: dest, bucketName: 's3' },
    log: (line) => lines.push(line),
    stream: new Writable({ write: (chunk, encoding, done) => done() }),
    retry: { attempts: 2, baseDelayMs: 0 },
    isTerminal: true,
    publicUrl: 'https://d111111abcdef8.cloudfront.net',
    confirm: async () => { throw new Error('should not ask'); },
    ...options,
  });
  return { ok, output: lines.join('\n') };
};

const bodyOf = (bucket, key) => bucket.objects.get(key)?.body.toString();
// What a "yes" to deleting them has to be informed by.
const NOT_IN_R2 = /not in R2[\s\S]*newer side since the move finished on 2026-12-24[\s\S]*added to S3 since[\s\S]*not saved anywhere else in the cloud/;
const count = (bucket, name) => bucket.commands.filter(c => c.name === name).length;

test('copies every object with its content type and verifies', async () => {
  const source = fakeBucket({ 'ute-100-2026/DSCF4036 1.jpg': 'photo', 'favorites.json': '[]' });
  source.objects.get('favorites.json').type = 'application/json';
  const dest = fakeBucket({ 'data/photos.json': 'list', 'albums.json': 'summary' });

  const { ok, output } = await run(source, dest);

  assert.equal(ok, true);
  assert.equal(bodyOf(dest, 'ute-100-2026/DSCF4036 1.jpg'), 'photo');
  assert.equal(dest.objects.get('favorites.json').type, 'application/json');
  assert.equal(bodyOf(dest, 'data/photos.json'), 'list');
  assert.match(output, /Verified: 2 object/);
});

test('a second run copies only what changed and the root JSON', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo', 'favorites.json': '[]' });
  const dest = fakeBucket();
  await run(source, dest);
  dest.commands.length = 0;

  await run(source, dest);

  assert.deepEqual(dest.commands.filter(c => c.name === 'PutObject').map(c => c.key), ['favorites.json']);
});

test('a stream that ends early is retried, reading the source again', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo' }, { truncate: { 'italy/a.jpg': 1 } });
  const dest = fakeBucket();

  const { ok } = await run(source, dest);

  assert.equal(ok, true);
  assert.equal(count(source, 'GetObject'), 2);
  assert.equal(count(dest, 'PutObject'), 1);
  assert.equal(bodyOf(dest, 'italy/a.jpg'), 'photo');
});

test('an object that stays truncated is never stored, and the others are still copied', async () => {
  const source = fakeBucket(
    { 'italy/a.jpg': 'photo', 'italy/b.jpg': 'other' },
    { truncate: { 'italy/a.jpg': 99 } },
  );
  const dest = fakeBucket();

  const { ok, output } = await run(source, dest);

  assert.equal(ok, false);
  assert.equal(dest.objects.has('italy/a.jpg'), false);
  assert.equal(bodyOf(dest, 'italy/b.jpg'), 'other');
  assert.match(output, /Failed to copy 1[\s\S]*italy\/a\.jpg: .*4 of 5 bytes/);
});

test('a truncated multipart upload is aborted, never completed', async () => {
  const big = 'x'.repeat(11 * 1024 * 1024);
  const source = fakeBucket({ 'italy/big.jpg': big }, { truncate: { 'italy/big.jpg': 99 } });
  const dest = fakeBucket();

  const { ok } = await run(source, dest);

  assert.equal(ok, false);
  assert.equal(count(dest, 'CompleteMultipartUpload'), 0);
  assert.equal(count(dest, 'AbortMultipartUpload'), 2);
  assert.equal(dest.objects.has('italy/big.jpg'), false);
});

test('copies a multipart object whole', async () => {
  const big = 'x'.repeat(11 * 1024 * 1024);
  const source = fakeBucket({ 'italy/big.jpg': big });
  const dest = fakeBucket();

  const { ok } = await run(source, dest);

  assert.equal(ok, true);
  assert.equal(dest.objects.get('italy/big.jpg').body.length, big.length);
});

test('only ever reads the source', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo' });
  await run(source, fakeBucket({ 'italy/gone.jpg': 'x' }), { prune: true, confirm: async () => 'yes' });
  const names = new Set(source.commands.map(c => c.name));
  assert.deepEqual([...names].sort(), ['GetObject', 'HeadObject', 'ListObjectsV2']);
});

test('without --prune, extras are reported and the run fails', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo' });
  const dest = fakeBucket({ 'italy/gone.jpg': 'x' });

  const { ok, output } = await run(source, dest);

  assert.equal(ok, false);
  assert.equal(dest.objects.has('italy/gone.jpg'), true);
  assert.match(output, /italy\/gone\.jpg/);
  assert.match(output, NOT_IN_R2);
  assert.match(output, /npm run migrate:copy -- --prune/);
});

test('--prune lists what it would delete and deletes after "yes"', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo' });
  const dest = fakeBucket({ 'italy/gone 1.jpg': 'x', 'data/photos.json': 'list', 'albums.json': 's' });
  let shown;

  const { ok } = await run(source, dest, {
    prune: true,
    log: (line) => { shown = `${shown ?? ''}${line}\n`; },
    confirm: async () => {
      assert.match(shown, /italy\/gone 1\.jpg/);
      assert.match(shown, NOT_IN_R2);
      return 'yes';
    },
  });

  assert.equal(ok, true);
  assert.deepEqual([...dest.objects.keys()].sort(), ['albums.json', 'data/photos.json', 'italy/a.jpg']);
});

test('--prune deletes nothing for any other answer', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo' });
  const dest = fakeBucket({ 'italy/gone.jpg': 'x' });

  for (const answer of ['', 'y', 'no']) {
    const { ok } = await run(source, dest, { prune: true, confirm: async () => answer });
    assert.equal(ok, false);
  }
  assert.equal(count(dest, 'DeleteObject'), 0);
});

test('--prune refuses without a terminal, before touching anything', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo' });
  const dest = fakeBucket({ 'italy/gone.jpg': 'x' });

  await assert.rejects(run(source, dest, { prune: true, isTerminal: false }), /terminal/);
  assert.deepEqual(dest.commands, []);
});

test('refuses to run against an empty R2 listing', async () => {
  const dest = fakeBucket({ 'italy/a.jpg': 'x' });

  await assert.rejects(run(fakeBucket(), dest, { prune: true }), /R2 listing is empty/);
  assert.equal(count(dest, 'DeleteObject'), 0);
});

test('fails when the final listing does not match, even if every upload reported success', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo' });
  const dest = fakeBucket();
  const { send } = dest;
  dest.send = async (command) => (command.constructor.name === 'PutObjectCommand' ? {} : send(command));

  const { ok, output } = await run(source, dest);

  assert.equal(ok, false);
  assert.match(output, /missing from S3[\s\S]*italy\/a\.jpg/);
});

test('refuses after cutover, with or without --prune, before calling either service', async () => {
  for (const publicUrl of ['https://photos.joneisen.me', undefined]) {
    for (const prune of [false, true]) {
      const source = fakeBucket({ 'italy/a.jpg': 'photo' });
      const dest = fakeBucket({ 'italy/new.jpg': 'x' });

      await assert.rejects(run(source, dest, { publicUrl, prune }), /finished on 2026-12-24\. S3 is the newer side/);
      assert.deepEqual([...source.commands, ...dest.commands], []);
    }
  }
});

test('a successful copy ends by reminding to publish; a failed one does not', async () => {
  const good = await run(fakeBucket({ 'italy/a.jpg': 'photo' }), fakeBucket());
  assert.match(good.output.split('\n').at(-1), /npm run publish/);

  const bad = await run(fakeBucket({ 'italy/a.jpg': 'photo' }), fakeBucket({ 'italy/gone.jpg': 'x' }));
  assert.doesNotMatch(bad.output, /npm run publish/);
});

// Runs `change` on the source just after the first time it is read.
const changeDuringCopy = (source, change) => {
  const { send } = source;
  let changed = false;
  source.send = async (command) => {
    const response = await send(command);
    if (command.constructor.name === 'GetObjectCommand' && !changed) {
      changed = true;
      change(source.objects);
    }
    return response;
  };
};

test('fails when a photo is replaced in R2 during the run, even at the same size', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo', 'italy/b.jpg': 'other' });
  changeDuringCopy(source, (objects) => { objects.get('italy/a.jpg').etag = '"new"'; });

  const { ok, output } = await run(source, fakeBucket());

  assert.equal(ok, false);
  assert.match(output, /1 object\(s\) changed in R2[^\n]*\n  italy\/a\.jpg\n[\s\S]*Run `npm run migrate:copy` again/);
  assert.doesNotMatch(output, /Verified/);
});

test('names a photo that disappeared from R2 during the run', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo', 'italy/b.jpg': 'other' });
  changeDuringCopy(source, (objects) => objects.delete('italy/a.jpg'));

  const { ok, output } = await run(source, fakeBucket());

  assert.equal(ok, false);
  assert.match(output, /changed in R2[^\n]*\n  italy\/a\.jpg/);
});

test('R2 objects under names only S3 may use fail the run and are not copied', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo', 'data/a.jpg': 'x', 'albums.json': 'y' });
  const dest = fakeBucket({ 'data/a.jpg': 'x', 'albums.json': 'y' });

  const { ok, output } = await run(source, dest);

  assert.equal(ok, false);
  assert.match(output, /2 object\(s\) in R2[^\n]*not copied[^\n]*\n  data\/a\.jpg\n  albums\.json/);
  assert.doesNotMatch(output, /Verified/);
  assert.deepEqual(dest.commands.filter(c => c.name === 'PutObject').map(c => c.key), ['italy/a.jpg']);
});

test('copy failures are shown before the prune prompt, and again at the end', async () => {
  const source = fakeBucket({ 'italy/a.jpg': 'photo' });
  const dest = fakeBucket({ 'italy/gone.jpg': 'x' }, { failPut: ['italy/a.jpg'] });
  const FAILED = /italy\/a\.jpg: access denied/g;
  const lines = [];
  let shown;

  const { ok } = await run(source, dest, {
    prune: true,
    log: (line) => lines.push(line),
    confirm: async () => { shown = lines.join('\n'); return 'no'; },
  });

  assert.equal(ok, false);
  assert.equal(shown.match(FAILED)?.length, 1);
  assert.equal(lines.join('\n').match(FAILED)?.length, 2);
});
