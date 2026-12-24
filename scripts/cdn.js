import { randomUUID } from 'crypto';
import { CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { createCloudFrontClient } from './s3client.js';

// Above this, one wildcard per album is sent instead of every path.
const MAX_PATHS = 1000;

// encodeURI, because CloudFront matches the path as a browser requests it.
const toPath = (key) => encodeURI(`/${key}`);

const albumWildcard = (key) =>
  (key.includes('/') ? `/${encodeURI(key.split('/')[0])}/*` : toPath(key));

export const invalidationPaths = (keys) => {
  const paths = [...new Set(keys.map(toPath))];
  return paths.length > MAX_PATHS ? [...new Set(keys.map(albumWildcard))] : paths;
};

// Never throws: by the time the cache is cleared the change in the bucket is
// done, and a stale copy is no reason to report that change as failed.
export const clearCdn = async (keys, { client, distributionId = process.env.DISTRIBUTION_ID } = {}) => {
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
    console.warn(`\nWarning: the CDN cache was not cleared: ${error.message}`);
    console.warn(`Old copies may be served until they expire. Paths:\n  ${paths.join('\n  ')}`);
    process.exitCode = 1;
  }
};
