import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { createJsonStore, isMissingObject } from './jsonStore.js';
import { createFileLock } from './fileLock.js';
import { createFakeS3 } from './testing/fakeS3.js';
import { noLock, tempDir } from './testing/tempDir.js';

const awsError = (name, status) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

const failingClient = (error) => ({ send: async () => { throw error; } });

const bodyClient = (text) => ({
  send: async () => ({ Body: { transformToString: async () => text } }),
});

const storeFor = (client) => createJsonStore('favorites.json', [], { client, bucketName: 'bucket' });

test('load parses the stored object', async () => {
  assert.deepEqual(await storeFor(bodyClient('["a/b.jpg"]')).load(), ['a/b.jpg']);
});

test('load returns the fallback when the object does not exist', async () => {
  assert.deepEqual(await storeFor(failingClient(awsError('NoSuchKey', 404))).load(), []);
});

// Reported as "empty", a blip would be written back over the real data.
test('load throws on any other failure instead of returning the fallback', async () => {
  await assert.rejects(storeFor(failingClient(awsError('TimeoutError'))).load(), /TimeoutError/);
  await assert.rejects(storeFor(failingClient(awsError('AccessDenied', 403))).load(), /AccessDenied/);
  await assert.rejects(storeFor(failingClient(awsError('NoSuchBucket', 404))).load(), /NoSuchBucket/);
  await assert.rejects(storeFor(bodyClient('not json')).load(), SyntaxError);
});

test('update writes the data as JSON under the key', async () => {
  const inputs = [];
  const client = {
    send: async ({ constructor, input }) => {
      if (constructor.name === 'GetObjectCommand') throw awsError('NoSuchKey', 404);
      inputs.push(input);
      return {};
    },
  };

  await createJsonStore('favorites.json', [], { client, bucketName: 'bucket', lock: noLock })
    .update(() => ['a/b.jpg']);

  assert.equal(inputs[0].Bucket, 'bucket');
  assert.equal(inputs[0].Key, 'favorites.json');
  assert.equal(inputs[0].ContentType, 'application/json');
  assert.deepEqual(JSON.parse(inputs[0].Body), ['a/b.jpg']);
});

// A save outside `update` would skip the lock.
test('a store offers no unlocked save', () => {
  assert.equal(storeFor(bodyClient('[]')).save, undefined);
});

test('isMissingObject recognises an absent object', () => {
  assert.equal(isMissingObject(Object.assign(new Error(), { name: 'NoSuchKey' })), true);
  assert.equal(isMissingObject(Object.assign(new Error(), { name: 'NotFound' })), true);
  assert.equal(isMissingObject({ $metadata: { httpStatusCode: 404 } }), true);
});

test('isMissingObject rejects failures that are not an absent object', () => {
  assert.equal(isMissingObject(Object.assign(new Error(), { name: 'AccessDenied' })), false);
  assert.equal(isMissingObject(awsError('NoSuchBucket', 404)), false);
  assert.equal(isMissingObject({ $metadata: { httpStatusCode: 500 } }), false);
  assert.equal(isMissingObject(new Error('socket hang up')), false);
  assert.equal(isMissingObject(undefined), false);
});

// ── update ────────────────────────────────────────────────────────────────────

const coversStore = (s3, lock = noLock) =>
  createJsonStore('album-covers.json', {}, { client: s3.client, bucketName: 'bucket', lock });
const stored = (s3) => JSON.parse(s3.objects.get('album-covers.json').toString());

test('overlapping updates both survive', async (t) => {
  const s3 = createFakeS3();
  const lock = createFileLock({ path: join(tempDir(t), '.edit.lock'), pollMs: 5 });
  // Two instances, as two programs would have.
  const [one, two] = [coversStore(s3, lock), coversStore(s3, lock)];

  await Promise.all([
    one.update(covers => ({ ...covers, italy: 'a.jpg' })),
    two.update(covers => ({ ...covers, japan: 'b.jpg' })),
  ]);

  assert.deepEqual(stored(s3), { italy: 'a.jpg', japan: 'b.jpg' });
});

test('update returns the new value', async () => {
  const next = await coversStore(createFakeS3()).update(covers => ({ ...covers, italy: 'a.jpg' }));

  assert.deepEqual(next, { italy: 'a.jpg' });
});

test('update does not save an unchanged value', async () => {
  const s3 = createFakeS3();
  s3.failOn('PutObjectCommand', 'album-covers.json', new Error('no save expected'));

  assert.deepEqual(await coversStore(s3).update(covers => covers), {});
});

test('update does not save after a failed read', async () => {
  const s3 = createFakeS3({ 'album-covers.json': '{"italy":"a.jpg"}' });
  s3.failOn('GetObjectCommand', 'album-covers.json', new Error('socket hang up'));

  await assert.rejects(coversStore(s3).update(() => ({})), /socket hang up/);

  assert.deepEqual(stored(s3), { italy: 'a.jpg' });
});
