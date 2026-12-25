import { Upload } from '@aws-sdk/lib-storage';
import { withRetry } from './retry.js';

export { contentTypeFor, SUPPORTED_EXTENSIONS } from './photoTypes.js';

// ── upload ────────────────────────────────────────────────────────────────────

// createBody is a factory, not a value, because a read stream cannot be replayed
// once consumed — a retry that reused one would silently upload a zero-byte
// object. Buffer callers can safely return the same buffer every time. It may be
// async, for a stream that has to be requested first.
export const uploadToS3 = (client, bucketName, { key, contentType, createBody }, hooks = {}) =>
  withRetry(async () => {
    hooks.onAttemptStart?.();

    const upload = new Upload({
      client,
      params: { Bucket: bucketName, Key: key, Body: await createBody(), ContentType: contentType },
    });

    upload.on('httpUploadProgress', ({ loaded }) => hooks.onProgress?.(loaded ?? 0));
    return upload.done();
  }, { ...hooks.retry, onRetry: hooks.onRetry });
