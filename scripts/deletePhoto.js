import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client, getBucketName } from './s3client.js';
import { thumbnailKey, webKey } from './keys.js';
import { clearCdn } from './cdn.js';
import { albumSlugFromKey, filenameFromKey } from './favorites.js';
import { createJsonStore } from './jsonStore.js';
import { FAVORITES_KEY } from './favoritesStore.js';
import { COVERS_KEY } from './coversStore.js';
import { LENS_OVERRIDES_KEY } from './lensOverridesStore.js';
import { EXIF_CACHE_KEY } from './exifStore.js';
import { setLensOverride } from './lensOverrides.js';
import { assertNotRenaming } from './albumActions.js';
import { createPendingQueue } from './pendingOriginals.js';

// ── pure helpers ──────────────────────────────────────────────────────────────

export const removeKey = (favorites, key) => favorites.filter(k => k !== key);

const without = (object, key) => {
  if (!(key in object)) return object;
  const { [key]: _removed, ...rest } = object;
  return rest;
};

export const clearCoverIfMatches = (covers, albumSlug, filename) =>
  (covers[albumSlug] === filename ? without(covers, albumSlug) : covers);

// ── effect: delete the photo's S3 objects, then clean up references ─────────────

// An error has `filesDeleted` set if only the cleanup is left to do.

export const deletePhoto = async (key, {
  client = createS3Client(),
  bucketName = getBucketName(),
  clear = clearCdn,
  queue = createPendingQueue(),
  lock,
  recordPath,
} = {}) => {
  assertNotRenaming(key, { recordPath });

  // Fails on a damaged queue before anything is deleted, since the photo could
  // not then be taken out of it.
  queue.load();

  const objectKeys = [key, thumbnailKey(key), webKey(key)];
  // Cleared even after a partial failure, and before the cleanup below can
  // fail, so that a deleted photo is not left being served.
  try {
    for (const objectKey of objectKeys) {
      await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: objectKey }));
    }
  } finally {
    await clear(objectKeys);
  }

  const update = (storeKey, fallback, change) =>
    createJsonStore(storeKey, fallback, { client, bucketName, lock }).update(change);

  try {
    // A queued original is uploaded by a later `upload:originals` run regardless
    // of what has since happened in S3. Leaving it queued after a delete would
    // re-publish the original (with no derivatives) and resurrect this photo.
    await queue.remove(key);

    await update(FAVORITES_KEY, [], favorites =>
      (favorites.includes(key) ? removeKey(favorites, key) : favorites));
    await update(COVERS_KEY, {}, covers =>
      clearCoverIfMatches(covers, albumSlugFromKey(key), filenameFromKey(key)));
    await update(LENS_OVERRIDES_KEY, {}, overrides => setLensOverride(overrides, key, '').overrides);
    await update(EXIF_CACHE_KEY, {}, cache => without(cache, key));
  } catch (error) {
    throw Object.assign(
      new Error(`${key}: the photo's files are deleted, but its cleanup is unfinished: ${error.message}`
        + '\nDelete it again to finish.', { cause: error }),
      { filesDeleted: true },
    );
  }
};
