import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client, getBucketName } from './s3client.js';

// A missing bucket is also a 404, but it means misconfiguration, not an object
// that has yet to be written.
export const isMissingObject = (error) =>
  error?.name !== 'NoSuchBucket' && (
    error?.name === 'NoSuchKey' ||
    error?.name === 'NotFound' ||
    error?.$metadata?.httpStatusCode === 404
  );

export const createJsonStore = (key, fallback, { client, bucketName } = {}) => {
  const target = () => ({
    s3: client ?? createS3Client(),
    Bucket: bucketName ?? getBucketName(),
  });

  return {
    // Only an absent object is empty. Callers write back what they read, so a
    // transient failure reported as "empty" would erase the real data.
    load: async () => {
      const { s3, Bucket } = target();
      try {
        const response = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
        return JSON.parse(await response.Body.transformToString());
      } catch (error) {
        if (isMissingObject(error)) return fallback;
        throw error;
      }
    },
    save: async (data) => {
      const { s3, Bucket } = target();
      await s3.send(new PutObjectCommand({
        Bucket,
        Key: key,
        Body: JSON.stringify(data, null, 2),
        ContentType: 'application/json',
      }));
    },
  };
};
