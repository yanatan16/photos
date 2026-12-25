import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { fileURLToPath } from 'url';
import { createS3Client, getBucketName } from './s3client.js';
import { createExclusive, createFileLock } from './fileLock.js';

// One lock for every store: edits are short, and one is simple to reason about.
const EDIT_LOCK_PATH = fileURLToPath(new URL('../.edit.lock', import.meta.url));

export const lockEdits = createFileLock({ path: EDIT_LOCK_PATH, pollMs: 50 });

const editExclusive = createExclusive(lockEdits);

// A missing bucket is also a 404, but it means misconfiguration, not an object
// that has yet to be written.
export const isMissingObject = (error) =>
  error?.name !== 'NoSuchBucket' && (
    error?.name === 'NoSuchKey' ||
    error?.name === 'NotFound' ||
    error?.$metadata?.httpStatusCode === 404
  );

export const createJsonStore = (key, fallback, { client, bucketName, lock } = {}) => {
  const exclusive = lock ? createExclusive(lock) : editExclusive;

  const target = () => ({
    s3: client ?? createS3Client(),
    Bucket: bucketName ?? getBucketName(),
  });

  // Only an absent object is empty. Callers write back what they read, so a
  // transient failure reported as "empty" would erase the real data.
  const load = async () => {
    const { s3, Bucket } = target();
    try {
      const response = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
      return JSON.parse(await response.Body.transformToString());
    } catch (error) {
      if (isMissingObject(error)) return fallback;
      throw error;
    }
  };

  const save = async (data) => {
    const { s3, Bucket } = target();
    await s3.send(new PutObjectCommand({
      Bucket,
      Key: key,
      Body: JSON.stringify(data, null, 2),
      ContentType: 'application/json',
    }));
  };

  // Loading and saving under one lock, so that two programs editing at once do
  // not drop each other's changes. `change` returns a new value, or the one it
  // was given to leave the object alone.
  const update = (change) => exclusive(async () => {
    const current = await load();
    const next = change(current);
    if (next !== current) await save(next);
    return next;
  });

  // `save` stays private: a write outside `update` would skip the lock.
  return { load, update };
};
