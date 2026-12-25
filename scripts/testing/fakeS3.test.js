import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'stream';
import {
  CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand,
} from '@aws-sdk/client-s3';
import { createFakeS3 } from './fakeS3.js';
import { listAllObjects } from '../s3list.js';
import { uploadToS3 } from '../upload.js';
import { isMissingObject } from '../jsonStore.js';

const send = (s3, Command, input) => s3.client.send(new Command({ Bucket: 'bucket', ...input }));
const read = async (s3, Key, Range) => (await send(s3, GetObjectCommand, { Key, Range })).Body.transformToString();

test('get reads what was stored, whole or by range', async () => {
  const s3 = createFakeS3({ 'a/1.jpg': '0123456789' });

  assert.equal(await read(s3, 'a/1.jpg'), '0123456789');
  assert.equal(await read(s3, 'a/1.jpg', 'bytes=0-3'), '0123');
  assert.equal(await read(s3, 'a/1.jpg', 'bytes=8-131071'), '89');

  const chunks = [];
  for await (const chunk of (await send(s3, GetObjectCommand, { Key: 'a/1.jpg' })).Body) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), '0123456789');
});

test('a missing object fails as it does in S3', async () => {
  const s3 = createFakeS3();

  await assert.rejects(read(s3, 'none'), (error) =>
    error.name === 'NoSuchKey' && error.$metadata.httpStatusCode === 404 && isMissingObject(error));
  await assert.rejects(send(s3, HeadObjectCommand, { Key: 'none' }), { name: 'NotFound' });
});

test('put, head, copy and delete', async () => {
  const s3 = createFakeS3();
  await send(s3, PutObjectCommand, { Key: 'a/x 1+2.jpg', Body: 'photo', ContentType: 'image/jpeg' });

  const head = await send(s3, HeadObjectCommand, { Key: 'a/x 1+2.jpg' });
  assert.equal(head.ContentLength, 5);
  assert.equal(head.ContentType, 'image/jpeg');
  assert.ok(head.LastModified instanceof Date);

  await send(s3, CopyObjectCommand, { CopySource: 'bucket/a/x%201%2B2.jpg', Key: 'b/x.jpg' });
  assert.equal(s3.objects.get('b/x.jpg').toString(), 'photo');
  assert.equal((await send(s3, HeadObjectCommand, { Key: 'b/x.jpg' })).ContentType, 'image/jpeg');

  await send(s3, DeleteObjectCommand, { Key: 'a/x 1+2.jpg' });
  // S3 reports success for a key that is already gone.
  await send(s3, DeleteObjectCommand, { Key: 'a/x 1+2.jpg' });
  assert.deepEqual([...s3.objects.keys()], ['b/x.jpg']);
});

test('an ETag follows the content, and a multipart one is lost by copying', async () => {
  const s3 = createFakeS3({ 'a/1.jpg': 'photo', 'a/2.jpg': 'photo', 'a/3.jpg': 'other' });
  s3.markMultipart('a/2.jpg');
  const plain = '"5ae0c1c8a5260bc7b6648f6fbd115c35"';

  assert.equal((await send(s3, PutObjectCommand, { Key: 'b/1.jpg', Body: 'photo' })).ETag, plain);
  assert.equal((await send(s3, CopyObjectCommand, { CopySource: 'bucket/a/2.jpg', Key: 'b/2.jpg' })).CopyObjectResult.ETag, plain);

  const etags = Object.fromEntries((await listAllObjects(s3.client, 'bucket')).map(({ Key, ETag }) => [Key, ETag]));
  assert.equal(etags['a/1.jpg'], plain);
  assert.match(etags['a/2.jpg'], /^"[0-9a-f]{32}-2"$/);
  assert.notEqual(etags['a/3.jpg'], plain);
  assert.equal(etags['b/2.jpg'], plain);
  assert.equal((await send(s3, HeadObjectCommand, { Key: 'a/2.jpg' })).ETag, etags['a/2.jpg']);
});

test('listing is paginated, sorted and filtered by prefix', async () => {
  const names = Array.from({ length: 1001 }, (_, i) => `a/${String(i).padStart(4, '0')}.jpg`);
  const s3 = createFakeS3(Object.fromEntries([...names].reverse().concat('b/1.jpg').map(key => [key, 'xy'])));

  const objects = await listAllObjects(s3.client, 'bucket', 'a/');

  assert.deepEqual(objects.map(object => object.Key), names);
  assert.equal(objects[0].Size, 2);
  assert.ok(objects[0].LastModified instanceof Date);
});

test('failOn fails one command on one key until it is cleared', async () => {
  const s3 = createFakeS3({ k: 'v' });
  s3.failOn('GetObjectCommand', 'k', new Error('socket hang up'));

  await assert.rejects(read(s3, 'k'), /socket hang up/);
  await send(s3, HeadObjectCommand, { Key: 'k' });

  s3.failOn('GetObjectCommand', 'k', null);
  assert.equal(await read(s3, 'k'), 'v');
});

// The scripts upload through lib-storage, which needs more of a client than send.
test('uploadToS3 works against it, from a buffer or a stream', async () => {
  const s3 = createFakeS3();

  await uploadToS3(s3.client, 'bucket', { key: 'a/1.jpg', contentType: 'image/jpeg', createBody: () => Buffer.from('one') });
  await uploadToS3(s3.client, 'bucket', { key: 'a/2.jpg', contentType: 'image/jpeg', createBody: () => Readable.from([Buffer.from('two')]) });

  assert.equal(s3.objects.get('a/1.jpg').toString(), 'one');
  assert.equal(s3.objects.get('a/2.jpg').toString(), 'two');
});

// Larger than one part, so lib-storage sends it as several.
test('uploadToS3 works against it for a large original', async () => {
  const s3 = createFakeS3();
  const body = Buffer.alloc(12 * 1024 * 1024, 'photo');
  const loaded = [];

  await uploadToS3(s3.client, 'bucket', {
    key: 'a/1.jpg', contentType: 'image/jpeg', createBody: () => Readable.from([body]),
  }, { onProgress: (bytes) => loaded.push(bytes) });

  assert.ok(s3.objects.get('a/1.jpg').equals(body));
  assert.deepEqual([...s3.objects.keys()], ['a/1.jpg']);
  assert.equal(loaded.length, 3);
  const { ETag, ContentType } = await send(s3, HeadObjectCommand, { Key: 'a/1.jpg' });
  assert.match(ETag, /-3"$/);
  assert.equal(ContentType, 'image/jpeg');
});
