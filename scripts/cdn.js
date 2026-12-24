import { randomUUID } from 'crypto';
import { CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { createCloudFrontClient } from './s3client.js';

// Past this many paths in one album, its wildcard is sent instead. CloudFront
// bills a wildcard as one path, and refilling an album's cache is harmless.
const MAX_ALBUM_PATHS = 10;

// encodeURI, because CloudFront matches the path as a browser requests it.
const toPath = (key) => encodeURI(`/${key}`);

// null for a root key, which has no folder to collapse into.
const albumOf = (key) => (key.includes('/') ? key.split('/')[0] : null);

export const invalidationPaths = (keys) => {
  const pathsByAlbum = new Map();
  for (const key of keys) {
    const album = albumOf(key);
    pathsByAlbum.set(album, (pathsByAlbum.get(album) ?? new Set()).add(toPath(key)));
  }

  return [...pathsByAlbum].flatMap(([album, paths]) =>
    (album !== null && paths.size > MAX_ALBUM_PATHS ? [`${toPath(album)}/*`] : [...paths]));
};

// Throws, with the paths left uncleared on the error. For callers that may not
// print or set the exit code; the rest use clearCdn.
export const invalidateCdn = async (keys, { client, distributionId = process.env.DISTRIBUTION_ID } = {}) => {
  if (keys.length === 0) return;
  const paths = invalidationPaths(keys);

  try {
    if (!distributionId) throw new Error('Missing DISTRIBUTION_ID in environment variables');
    await (client ?? createCloudFrontClient()).send(new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: {
        CallerReference: randomUUID(),
        Paths: { Quantity: paths.length, Items: paths },
      },
    }));
  } catch (error) {
    throw Object.assign(error, { paths });
  }
};

export const warnCdnNotCleared = ({ message, paths = [] }) => {
  console.warn(`\nWarning: the CDN cache was not cleared: ${message}`);
  console.warn(`Old copies may be served until they expire. Paths:\n  ${paths.join('\n  ')}`);
  process.exitCode = 1;
};

// Never throws: by the time the cache is cleared the change in the bucket is
// done, and a stale copy is no reason to report that change as failed.
export const clearCdn = async (keys, options) => {
  try {
    await invalidateCdn(keys, options);
  } catch (error) {
    warnCdnNotCleared(error);
  }
};
