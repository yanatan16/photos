import { createHash } from 'node:crypto';

// 128 random bits as base64url. The id goes into S3 keys, cookie paths and
// signed policies, so nothing else may pass.
const ALBUM_ID = /^[A-Za-z0-9_-]{22}$/;

export const isAlbumId = (value) => typeof value === 'string' && ALBUM_ID.test(value);

// Outside `p/`, the only part of the bucket that CloudFront may read.
export const accessKey = (id) => `access/${id}.json`;

export const albumJsonKey = (id) => `p/${id}/album.json`;
export const thumbKey = (id, filename) => `p/${id}/view/thumb/${filename}`;
export const webViewKey = (id, filename) => `p/${id}/view/web/${filename}`;
export const fullKey = (id, filename) => `p/${id}/full/${filename}`;

// The fingerprint folder means a new zip never replaces one that is being
// downloaded or cached.
export const zipKey = (id, fingerprint, slug) =>
  `p/${id}/full/${fingerprint.slice(0, 16)}/${slug}.zip`;

// Says which originals a zip holds. Null when there is nothing to zip yet.
export const zipFingerprint = (photos) => {
  if (photos.length === 0 || photos.some(({ fullTag }) => !fullTag)) return null;

  // Not localeCompare: the Mac and the Lambda have to agree on the order.
  const pairs = photos
    .map(({ filename, fullTag }) => [filename, fullTag])
    .sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
  return createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
};
