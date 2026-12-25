import { createReadStream, statSync } from 'fs';
import { fileURLToPath } from 'url';
import { basename } from 'path';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { mapWithConcurrency } from './concurrency.js';
import { uploadToS3, contentTypeFor } from './upload.js';
import { listAlbumKeys } from './s3list.js';
import { invalidateCdn } from './cdn.js';
import { createFileLock } from './fileLock.js';

// Shared by the upload:originals command and the admin server, which runs for a
// long time: nothing here prints, exits or sets the exit code.

// ── filesystem ────────────────────────────────────────────────────────────────

// One stat decides both existence and size. Checking them separately leaves a
// window where a file can vanish between the two calls, and an ENOENT there
// would throw out of the batch instead of being handled as a missing entry.
//
// null only if the file is not there. Any other failure, such as a folder that
// may not be read, says nothing about the file, and is thrown.
const sizeOf = (path) => {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`the local file could not be read: ${error.message}`, { cause: error });
  }
};

const lookFor = (entry) => {
  try {
    return { entry, size: sizeOf(entry.localPath) };
  } catch (error) {
    return { entry, error };
  }
};

// ── CDN ───────────────────────────────────────────────────────────────────────

// Only an original that overwrote one can have a stale copy in the CDN, and
// clearing first-time uploads would spend billed invalidation paths on nothing.
export const replacedKeys = (uploadedKeys, presentKeys) =>
  uploadedKeys.filter(key => presentKeys.has(key));

// Has to run before the uploads, after which every key exists.
const listPresentKeys = async (client, bucketName, keys) => {
  const albums = [...new Set(keys.map(key => key.split('/')[0]))];
  const listings = await Promise.all(albums.map(album => listAlbumKeys(client, bucketName, album)));
  return new Set(listings.flatMap(listing => [...listing]));
};

// ── confirmation ──────────────────────────────────────────────────────────────

// A resolved upload alone is not proof: the staged copy may be the only other
// one, so S3 must also hold as many bytes as the local file.
const assertStored = async (client, bucketName, { key, localPath }) => {
  let ContentLength;
  try {
    ({ ContentLength } = await client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key })));
  } catch (error) {
    throw new Error(`uploaded, but S3 could not be checked: ${error.message}`, { cause: error });
  }
  const size = sizeOf(localPath);
  if (size === null || ContentLength !== size) {
    throw new Error(`S3 holds ${ContentLength} bytes but the local file has ${size ?? 'gone'}`);
  }
};

// ── one run at a time ─────────────────────────────────────────────────────────

const LOCK_PATH = fileURLToPath(new URL('../.originals.lock', import.meta.url));

// For every program that calls uploadOriginals to hold while it does. Two at once
// could be sending an older and a newer original of the same photo. If the older
// landed last, S3 would keep that one, and the newer one's only copy would
// already be gone. Whole-album actions hold it too, and so does the admin while it
// deletes a photo: see albumActions.js, which also has the order that locks are
// taken in.
//
// Whoever takes it to upload must then check that no rename is unfinished. The
// album is under two names, and a newer original sent to one of them would differ
// from the copy under the other, which stops the rename for good.
export const lockOriginals = createFileLock({ path: LOCK_PATH, timeoutMs: 0 });

// ── upload ────────────────────────────────────────────────────────────────────

// Takes the hooks uploadPhotos takes, with a `note` for onFinish if something is
// left to say about an original that was uploaded, and two for a caller that
// lists the items up front:
// - `onPlan({ items, dropped })`: once the files have been looked for, before the
//   missing ones are dropped from the queue.
// - `onUploads(items)`: once the bucket has been listed, before the first upload,
//   and only if there is something to upload. It may return the hooks to use for
//   the items in place of the ones given.
//
// An original whose file could not be looked at is in the results as failed, and
// stays queued. Only the hooks given hear of it, as it is never uploaded.
//
// `bucketName` may be a function, asked only if there is something to upload.
// `cdnError` is set only when the CDN could not be cleared. `retry` takes
// withRetry's options.
export const uploadOriginals = async ({
  client,
  bucketName,
  queue,
  entries = queue.load(),
  concurrency = 6,
  hooks = {},
  send = uploadToS3,
  clear = invalidateCdn,
  isStaged = () => false,
  removeStaged,
  retry,
}) => {
  const looked = entries.map(lookFor);
  const dropped = looked.filter(({ size }) => size === null).map(({ entry }) => entry);
  const itemFor = ({ entry: { key, localPath }, size = 0 }) => ({
    id: key, key, localPath, name: basename(localPath), totalBytes: size,
  });
  const unreadable = looked.filter(({ error }) => error)
    .map(({ error, ...found }) => ({ item: itemFor(found), error }));
  const ready = looked.filter(({ size, error }) => !error && size !== null)
    .map(found => ({ entry: found.entry, item: itemFor(found) }));

  // A moved or deleted original will never upload, so it is dropped rather than
  // reported again on every run. A newer entry for the same key stays.
  hooks.onPlan?.({ items: ready.map(({ item }) => item), dropped });
  for (const { item, error } of unreadable) hooks.onFinish?.(item, { error });
  for (const entry of dropped) await queue.removeEntry(entry);
  if (ready.length === 0) return { results: unreadable, dropped };

  const entryOf = new Map(ready.map(({ item, entry }) => [item, entry]));
  const items = [...entryOf.keys()];
  const bucket = typeof bucketName === 'function' ? bucketName() : bucketName;
  const presentKeys = await listPresentKeys(client, bucket, items.map(item => item.key));
  const itemHooks = hooks.onUploads?.(items) ?? hooks;
  // Noted as each transfer lands: a task can still fail afterwards, with the
  // object already replaced.
  const uploadedKeys = [];

  const outcomes = await mapWithConcurrency(items, concurrency, async (item) => {
    itemHooks.onStart?.(item);
    itemHooks.onTotal?.(item, item.totalBytes);

    let remaining;
    try {
      await send(client, bucket, {
        key: item.key,
        contentType: contentTypeFor(item.localPath),
        createBody: () => createReadStream(item.localPath),
      }, {
        retry,
        onAttemptStart: () => itemHooks.onProgress?.(item, 0),
        onProgress: (loaded) => itemHooks.onProgress?.(item, loaded),
        onRetry: ({ attempt, attempts }) => {
          itemHooks.onProgress?.(item, 0);
          itemHooks.onNote?.(item, `retry ${attempt}/${attempts - 1}`);
        },
      });
      uploadedKeys.push(item.key);
      await assertStored(client, bucket, item);

      // Removed one at a time as each lands, so Ctrl-C leaves an accurate
      // manifest and a re-run resumes instead of restarting.
      try {
        remaining = await queue.removeEntry(entryOf.get(item));
      } catch (error) {
        // The upload itself succeeded — a failure here is the manifest write,
        // not the transfer, and must not be reported as an upload failure.
        throw new Error(`uploaded, but failed to update the queue: ${error.message}`);
      }
    } catch (error) {
      itemHooks.onFinish?.(item, { error });
      throw error;
    }

    // Another entry may still need the file: an album rename re-keys the queue,
    // perhaps while this was uploading.
    const stillQueued = remaining.some(entry => entry.localPath === item.localPath);
    let note;
    if (!stillQueued && isStaged(item.localPath)) {
      try {
        await removeStaged(item.localPath);
      } catch (error) {
        // The original is safe in S3; a copy left behind only costs disk space.
        note = `staged copy not removed: ${error.message}`;
        itemHooks.onNote?.(item, note);
      }
    }
    itemHooks.onFinish?.(item, note && { note });
  });

  let cdnError;
  try {
    await clear(replacedKeys(uploadedKeys, presentKeys));
  } catch (error) {
    cdnError = error;
  }

  return {
    results: [...unreadable, ...outcomes.map(({ item, error }) => (error ? { item, error } : { item }))],
    dropped,
    ...(cdnError && { cdnError }),
  };
};
