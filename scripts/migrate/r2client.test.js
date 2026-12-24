import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { createReadOnlyClient } from './r2client.js';

const recordingClient = () => {
  const sent = [];
  return { sent, send: async (command) => { sent.push(command); return {}; } };
};

test('the R2 client passes on list, get and head', async () => {
  const inner = recordingClient();
  const client = createReadOnlyClient(inner);

  for (const Command of [ListObjectsV2Command, GetObjectCommand, HeadObjectCommand]) {
    await client.send(new Command({ Bucket: 'b', Key: 'k' }));
  }
  assert.equal(inner.sent.length, 3);
});

test('the R2 client refuses every command that could write', async () => {
  const inner = recordingClient();
  const client = createReadOnlyClient(inner);

  for (const Command of [
    PutObjectCommand, DeleteObjectCommand, DeleteObjectsCommand,
    CopyObjectCommand, CreateMultipartUploadCommand,
  ]) {
    await assert.rejects(client.send(new Command({ Bucket: 'b', Key: 'k' })), /read-only/);
  }
  assert.deepEqual(inner.sent, []);
  // Only send is exposed, so the underlying client cannot be reached around it.
  assert.deepEqual(Object.keys(client), ['send']);
});
