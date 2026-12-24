import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'stream';
import { contentTypeFor, SUPPORTED_EXTENSIONS, uploadToS3 } from './upload.js';

test('contentTypeFor maps known image extensions', () => {
  assert.equal(contentTypeFor('/photos/a.jpg'), 'image/jpeg');
  assert.equal(contentTypeFor('/photos/a.JPEG'), 'image/jpeg');
  assert.equal(contentTypeFor('/photos/a.png'), 'image/png');
  assert.equal(contentTypeFor('/photos/a.webp'), 'image/webp');
  assert.equal(contentTypeFor('/photos/a.avif'), 'image/avif');
});

test('contentTypeFor falls back to a generic type', () => {
  assert.equal(contentTypeFor('/photos/a.xyz'), 'application/octet-stream');
});

test('SUPPORTED_EXTENSIONS excludes heic and heif — sharp here cannot decode them', () => {
  assert.equal(SUPPORTED_EXTENSIONS.has('.heic'), false);
  assert.equal(SUPPORTED_EXTENSIONS.has('.heif'), false);
  assert.equal(SUPPORTED_EXTENSIONS.has('.jpg'), true);
});

test('uploadToS3 awaits an async createBody and calls it again on retry', async () => {
  const stored = [];
  let puts = 0;
  const client = {
    config: {
      requestHandler: {},
      endpoint: async () => ({ protocol: 'https:', hostname: 's3.test', path: '/' }),
    },
    send: async ({ input }) => {
      puts += 1;
      if (puts === 1) throw new Error('socket hang up');
      stored.push(Buffer.from(input.Body).toString());
      return {};
    },
  };
  let bodies = 0;

  await uploadToS3(client, 'bucket', {
    key: 'italy/a.jpg',
    contentType: 'image/jpeg',
    createBody: async () => {
      bodies += 1;
      return Readable.from([Buffer.from('photo')]);
    },
  }, { retry: { baseDelayMs: 0 } });

  assert.equal(bodies, 2);
  assert.deepEqual(stored, ['photo']);
});
