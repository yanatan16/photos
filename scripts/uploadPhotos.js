import { readFile } from 'fs/promises';
import { resolve } from 'path';
import { mapWithConcurrency } from './concurrency.js';
import { makeThumbnail, makeWebSized } from './derivatives.js';
import { uploadToS3 } from './upload.js';
import { thumbnailKey, webKey, logicalPhotoKeys } from './keys.js';
import { invalidateCdn } from './cdn.js';
import { listAlbumKeys } from './s3list.js';
import { withRetry } from './retry.js';
import { parseExif } from './exif.js';
import { createJsonStore } from './jsonStore.js';
import { EXIF_CACHE_KEY, updateExifCache } from './exifStore.js';

// Shared by the upload command and the admin server, which runs for a long
// time: nothing here prints, exits or sets the exit code.

// ── one photo ─────────────────────────────────────────────────────────────────

// The thumbnail and web uploads (sequential — see the send site below) each
// report an absolute cumulative `loaded`, not a delta. They're tracked in
// separate slots and summed so the task's progress reflects both.
const createByteTracker = (report) => {
  const loaded = { thumbnail: 0, web: 0 };
  return (which) => (bytes) => {
    loaded[which] = bytes;
    report(loaded.thumbnail + loaded.web);
  };
};

const uploadPhoto = async (client, bucketName, item, { hooks, send, retry }) => {
  const original = await readFile(item.filePath);

  hooks.onNote?.(item, 'resizing');
  // Read from the whole original on disk: a richer source than the 128KB range
  // read process.js falls back to, and it costs nothing here — the bytes are
  // already in hand.
  const [thumbnail, web, exif] = await Promise.all([
    makeThumbnail(original),
    makeWebSized(original),
    parseExif(original),
  ]);

  hooks.onTotal?.(item, thumbnail.length + web.length);
  hooks.onNote?.(item, 'uploading');

  const track = createByteTracker((bytes) => hooks.onProgress?.(item, bytes));
  const put = (which, key, body) => send(client, bucketName, {
    key,
    contentType: 'image/jpeg',
    createBody: () => body,
  }, {
    retry,
    onProgress: track(which),
    onRetry: ({ attempt, attempts }) => {
      track(which)(0);
      hooks.onNote?.(item, `retry ${attempt}/${attempts - 1}`);
    },
  });

  // Sequential, not Promise.all: `logicalPhotoKeys` (keys.js) treats a `.web/`
  // key as proof the photo exists but deliberately does NOT treat a thumbnail
  // alone as such (see `logicalPhotoKeys does not invent a photo from a
  // thumbnail alone` in keys.test.js). Uploading the thumbnail first means a
  // partial failure can only ever leave an invisible thumbnail orphan, never
  // a half-published photo.
  await put('thumbnail', thumbnailKey(item.key), thumbnail);
  await put('web', webKey(item.key), web);

  return exif;
};

// ── EXIF cache ────────────────────────────────────────────────────────────────

// Only photos that actually landed in S3. One whose upload failed has nothing
// there to describe, and caching it would make process.js treat the retry as
// already done.
export const exifFromResults = (results) =>
  Object.fromEntries(
    results
      .filter(result => !result.error)
      .map(result => [result.value.key, result.value.exif]),
  );

// One read-merge-write for the whole run rather than a save per photo: the
// cache is a single JSON object, rewritten whole each time.
const cacheExif = async (exifByKey, updateExif, retry) => {
  if (Object.keys(exifByKey).length === 0) return { exifSaved: true };

  try {
    await withRetry(() => updateExif(cache => ({ ...cache, ...exifByKey })), retry);
    return { exifSaved: true };
  } catch (exifError) {
    // The photos are already in S3, so this is not worth failing the upload
    // over — process.js exists to backfill exactly this.
    return { exifSaved: false, exifError };
  }
};

// ── upload ────────────────────────────────────────────────────────────────────

// `replacedKeys` holds the keys of photos being uploaded over, whose old small
// copies may still be in the CDN. `exifError` is set only when `exifSaved` is
// false, and `cdnError` only when the CDN could not be cleared. `retry` takes
// withRetry's options.
export const uploadPhotos = async ({
  client,
  bucketName,
  items,
  queue,
  concurrency = 6,
  replacedKeys = new Set(),
  hooks = {},
  send = uploadToS3,
  clear = invalidateCdn,
  updateExif = updateExifCache,
  retry,
}) => {
  const outcomes = await mapWithConcurrency(items, concurrency, async (item) => {
    hooks.onStart?.(item);

    let exif;
    try {
      exif = await uploadPhoto(client, bucketName, item, { hooks, send, retry });
      // Queued only after both derivatives land. A photo whose images failed
      // is one to re-run whole, not one to leave queued with nothing in S3.
      await queue.add({ localPath: resolve(item.filePath), key: item.key });
    } catch (error) {
      hooks.onFinish?.(item, { error });
      throw error;
    }

    hooks.onFinish?.(item);
    return { key: item.key, exif };
  });

  // Failed photos are included because one of their derivatives may have been
  // replaced before the failure.
  // A failure here must not lose the results or the EXIF of what did upload.
  let cdnError;
  try {
    await clear(items
      .filter(item => replacedKeys.has(item.key))
      .flatMap(item => [thumbnailKey(item.key), webKey(item.key)]));
  } catch (error) {
    cdnError = error;
  }

  const saved = await cacheExif(exifFromResults(outcomes), updateExif, retry);

  return {
    results: outcomes.map(({ item, error }) => (error ? { item, error } : { item })),
    ...saved,
    ...(cdnError && { cdnError }),
  };
};

// ── publish ───────────────────────────────────────────────────────────────────

const withoutDetails = ({ presentKeys, exifCache }) =>
  // An empty entry counts: it records a photo that has no EXIF to find.
  [...logicalPhotoKeys([...presentKeys])].filter(key => exifCache[key] === undefined).length;

// Publishing an incomplete album, or one with photos the EXIF cache does not
// cover, puts a visibly wrong album on the site: without EXIF, the album list
// dates a photo from S3's LastModified, which mis-sorts the album and can hand
// it the wrong cover.
//
// The whole album is checked, not just this run's photos: an earlier run that
// was interrupted, or could not save the cache, leaves photos behind that this
// run skips.
export const publishSkipReason = ({ failureCount, exifSaved = true, presentKeys, exifCache, checkError }) => {
  const reasons = [];

  if (failureCount > 0) {
    reasons.push(`${failureCount} photo(s) failed.\nRe-run the same command to retry just those.`);
  }

  if (checkError) {
    reasons.push(`Could not check this album's camera details: ${checkError.message}`
      + '\nRe-run this command to check again.');
  } else {
    const missing = withoutDetails({ presentKeys, exifCache });

    if (missing > 0) {
      reasons.push(`${missing} photo(s) in this album lack camera details, so it would publish with upload-time dates.`
        + '\nRun `npm run process`, which saves them and then publishes.');
    } else if (!exifSaved) {
      // Every photo has an entry, but a re-uploaded one may have an old one.
      reasons.push('EXIF was not cached for this run.\nRe-run this command once S3 is reachable.');
    }
  }

  return reasons.length > 0 ? reasons.join('\n') : null;
};

// A `publish` that throws is left to throw, so that a caller can tell a failed
// publish from an album held back. `checkError` is set only when the album could
// not be checked, and `missing` counts the photos without camera details.
export const checkAndPublish = async ({ client, bucketName, album, failureCount, exifSaved, publish }) => {
  let check;
  try {
    const [presentKeys, exifCache] = await Promise.all([
      listAlbumKeys(client, bucketName, album),
      createJsonStore(EXIF_CACHE_KEY, {}, { client, bucketName }).load(),
    ]);
    check = { presentKeys, exifCache };
  } catch (checkError) {
    check = { checkError };
  }

  const reason = publishSkipReason({ failureCount, exifSaved, ...check });
  if (reason) {
    return {
      published: false,
      reason,
      ...(check.checkError ? { checkError: check.checkError } : { missing: withoutDetails(check) }),
    };
  }

  await publish();
  return { published: true, reason: null };
};
