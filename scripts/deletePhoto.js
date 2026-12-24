import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client, getBucketName } from './s3client.js';
import { thumbnailKey, webKey } from './keys.js';
import { clearCdn } from './cdn.js';
import { albumSlugFromKey, filenameFromKey } from './favorites.js';
import { loadFavorites, saveFavorites } from './favoritesStore.js';
import { loadCovers, saveCovers } from './coversStore.js';
import { loadLensOverrides, saveLensOverrides } from './lensOverridesStore.js';
import { setLensOverride } from './lensOverrides.js';
import { createPendingQueue } from './pendingOriginals.js';

// ── pure helpers ──────────────────────────────────────────────────────────────

export const removeKey = (favorites, key) => favorites.filter(k => k !== key);

export const clearCoverIfMatches = (covers, albumSlug, filename) => {
  if (covers[albumSlug] !== filename) return covers;
  const { [albumSlug]: _removed, ...rest } = covers;
  return rest;
};

// ── effect: delete the photo's S3 objects, then clean up references ─────────────

export const deletePhoto = async (key) => {
  const client = createS3Client();
  const bucketName = getBucketName();

  const objectKeys = [key, thumbnailKey(key), webKey(key)];
  for (const objectKey of objectKeys) {
    await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: objectKey }));
  }
  // Straight after the deletes, so a failure in the cleanup below cannot leave
  // the deleted photo being served.
  await clearCdn(objectKeys);

  // A queued original is uploaded by a later `upload:originals` run regardless
  // of what has since happened in S3. Leaving it queued after a delete would
  // re-publish the original (with no derivatives) and resurrect this photo.
  await createPendingQueue().remove(key);

  const favorites = await loadFavorites();
  const cleanedFavorites = removeKey(favorites, key);
  if (cleanedFavorites.length !== favorites.length) {
    await saveFavorites(cleanedFavorites);
  }

  const covers = await loadCovers();
  const cleanedCovers = clearCoverIfMatches(covers, albumSlugFromKey(key), filenameFromKey(key));
  if (cleanedCovers !== covers) {
    await saveCovers(cleanedCovers);
  }

  const lensOverrides = await loadLensOverrides();
  const { overrides: cleanedOverrides, action } = setLensOverride(lensOverrides, key, '');
  if (action === 'cleared') {
    await saveLensOverrides(cleanedOverrides);
  }
};
