import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJsonStore, isMissingObject } from './jsonStore.js';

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

test('save writes the data as JSON under the key', async () => {
  const inputs = [];
  await storeFor({ send: async (command) => { inputs.push(command.input); } }).save(['a/b.jpg']);

  assert.equal(inputs[0].Bucket, 'bucket');
  assert.equal(inputs[0].Key, 'favorites.json');
  assert.equal(inputs[0].ContentType, 'application/json');
  assert.deepEqual(JSON.parse(inputs[0].Body), ['a/b.jpg']);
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
