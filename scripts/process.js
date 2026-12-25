import './env.js';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { pathToFileURL } from 'url';
import { createS3Client, getBucketName } from './s3client.js';
import { listAllObjects } from './s3list.js';
import { mapWithConcurrency, parseConcurrencyFlag } from './concurrency.js';
import { createProgressDisplay } from './progress.js';
import { withRetry } from './retry.js';
import { thumbnailKey, webKey, logicalPhotoKeys } from './keys.js';
import { makeThumbnail, makeWebSized } from './derivatives.js';
import { parseExif } from './exif.js';
import { EXIF_CACHE_KEY } from './exifStore.js';
import { createJsonStore } from './jsonStore.js';
import { assertNoUnfinishedRename } from './albumActions.js';
import { publishAfterChange } from './publishList.js';

// ── constants ─────────────────────────────────────────────────────────────────

const EXIF_FETCH_BYTES = 131072; // 128KB — enough for EXIF in any JPEG
const EXIF_CONCURRENCY = 8;
const IMAGE_CONCURRENCY = 4;

// ── helpers ───────────────────────────────────────────────────────────────────

const downloadObject = async (client, bucketName, key, range) => {
  const response = await client.send(new GetObjectCommand({ Bucket: bucketName, Key: key, Range: range }));
  const chunks = [];
  for await (const chunk of response.Body) chunks.push(chunk);
  return Buffer.concat(chunks);
};

const uploadObject = (client, bucketName, key, body) =>
  client.send(new PutObjectCommand({ Bucket: bucketName, Key: key, Body: body, ContentType: 'image/jpeg' }));

// ── EXIF extraction ───────────────────────────────────────────────────────────

const fetchExifChunk = (client, bucketName, key) =>
  downloadObject(client, bucketName, key, `bytes=0-${EXIF_FETCH_BYTES - 1}`);

// Returns how many photos failed.
const processExif = async ({ client, bucketName, photoKeys, force, concurrency, exifSourceKey, stream, retry, lock }) => {
  console.log('\n── EXIF extraction ──────────────────────────────────────────');
  const store = createJsonStore(EXIF_CACHE_KEY, {}, { client, bucketName, lock });
  // Read even with --force, so that a photo that fails keeps the entry it had.
  const cache = await store.load();
  const toProcess = force ? photoKeys : photoKeys.filter(key => cache[key] === undefined);

  if (force) console.log(`--force: reprocessing all ${photoKeys.length} photos`);
  else console.log(`Cache: ${Object.keys(cache).length} entries, ${toProcess.length} to process`);

  if (toProcess.length === 0) {
    console.log('All photos cached, nothing to do.');
    return 0;
  }

  // Only what this run read is saved, merged into the cache as it then is: the
  // copy loaded above is stale by now if anything else has edited it.
  const unsaved = new Map();
  let entryCount = Object.keys(cache).length;

  const saveUnsaved = async () => {
    if (unsaved.size === 0) return;
    const batch = Object.fromEntries(unsaved);
    const saved = await withRetry(() => store.update(current => ({ ...current, ...batch })), retry);
    entryCount = Object.keys(saved).length;
    for (const key of Object.keys(batch)) unsaved.delete(key);
  };

  // After one periodic save fails, the rest are left to the final save: each
  // would run its whole retry cycle, and a stuck lock makes that a long wait.
  let pendingSave = Promise.resolve();
  let saveFailed = false;
  const queueSave = () => {
    pendingSave = pendingSave
      .then(() => (saveFailed ? undefined : saveUnsaved()))
      .catch((error) => {
        saveFailed = true;
        console.warn(`\nWarning: could not save the cache yet: ${error.message}. Trying again at the end.`);
      });
  };

  const items = toProcess.map(key => ({ id: key, name: key, totalBytes: null }));
  const display = createProgressDisplay({
    label: `Extracting EXIF from ${items.length} photo(s)`,
    items,
    stream,
  });

  let done = 0;
  let results;

  try {
    results = await mapWithConcurrency(items, concurrency, async (item) => {
      display.startTask(item.id);

      try {
        const buffer = await withRetry(() => fetchExifChunk(client, bucketName, exifSourceKey(item.id)), {
          ...retry,
          onRetry: ({ attempt, attempts }) =>
            display.noteTask(item.id, `retry ${attempt}/${attempts - 1}`),
        });
        unsaved.set(item.id, await parseExif(buffer));
      } catch (error) {
        display.finishTask(item.id, { error });
        throw error;
      }

      display.finishTask(item.id);
      done += 1;
      if (done % 10 === 0) queueSave();
    });
  } finally {
    display.stop();
    await pendingSave;
    await saveUnsaved();
  }

  const failures = results.filter(result => result.error);
  console.log(`Saved cache (${entryCount} entries). Processed ${done} new photos.`);

  if (failures.length > 0) {
    console.error(`${failures.length} photo(s) failed EXIF extraction:`);
    for (const failure of failures) console.error(`  ${failure.item.id}: ${failure.error.message}`);
  }
  return failures.length;
};

// ── image resizing ────────────────────────────────────────────────────────────

// Returns how many photos failed.
const processImages = async ({ client, bucketName, photoKeys, objects, concurrency, stream, retry }) => {
  console.log('\n── Image processing ─────────────────────────────────────────');

  const presentKeys = new Set(objects.map(o => o.Key));
  const sizeByKey = new Map(objects.map(o => [o.Key, o.Size]));

  // Only photos whose original is actually in the bucket can be processed here —
  // this phase downloads the original to resize it. A photo whose original is
  // still queued locally already arrived with both derivatives, so it has
  // nothing to do; including it would just fail with NoSuchKey every run.
  const photosNeedingWork = photoKeys.filter(key =>
    presentKeys.has(key) &&
    (!presentKeys.has(thumbnailKey(key)) || !presentKeys.has(webKey(key)))
  );

  if (photosNeedingWork.length === 0) {
    console.log('All thumbnails and web-sized photos up to date.');
    return 0;
  }

  const items = photosNeedingWork.map(key => ({
    id: key,
    name: key,
    totalBytes: sizeByKey.get(key) ?? null,
  }));

  const display = createProgressDisplay({
    label: `Processing ${items.length} photo(s)`,
    items,
    stream,
  });

  let results;

  try {
    results = await mapWithConcurrency(items, concurrency, async (item) => {
      display.startTask(item.id);

      const onRetry = ({ attempt, attempts }) =>
        display.noteTask(item.id, `retry ${attempt}/${attempts - 1}`);

      try {
        const original = await withRetry(
          () => downloadObject(client, bucketName, item.id),
          { ...retry, onRetry },
        );
        display.updateTask(item.id, item.totalBytes ?? 0);

        const needsThumbnail = !presentKeys.has(thumbnailKey(item.id));
        const needsWeb = !presentKeys.has(webKey(item.id));

        display.noteTask(item.id, 'resizing');
        const [thumbnail, web] = await Promise.all([
          needsThumbnail ? makeThumbnail(original) : null,
          needsWeb ? makeWebSized(original) : null,
        ]);

        display.noteTask(item.id, 'uploading');
        await Promise.all([
          thumbnail && withRetry(
            () => uploadObject(client, bucketName, thumbnailKey(item.id), thumbnail),
            { ...retry, onRetry },
          ),
          web && withRetry(
            () => uploadObject(client, bucketName, webKey(item.id), web),
            { ...retry, onRetry },
          ),
        ].filter(Boolean));
      } catch (error) {
        display.finishTask(item.id, { error });
        throw error;
      }

      display.finishTask(item.id);
    });
  } finally {
    display.stop();
  }

  const failures = results.filter(result => result.error);
  console.log(`${results.length - failures.length}/${results.length} photo(s) processed.`);

  if (failures.length > 0) {
    console.error(`${failures.length} photo(s) failed:`);
    for (const failure of failures) console.error(`  ${failure.item.id}: ${failure.error.message}`);
  }
  return failures.length;
};

// ── main ──────────────────────────────────────────────────────────────────────

// A photo without EXIF would be published with its upload time as its date.
const holdReason = ({ exifFailures, imageFailures, force }) => {
  const failed = `${exifFailures} photo(s) failed EXIF extraction and ${imageFailures} failed image processing.`;

  // A photo that kept its old entry looks finished to a run without --force.
  return force && exifFailures > 0
    ? `${failed}\nThose that had camera details keep the old ones. Run \`npm run process -- --force\` again to redo every photo.`
    : `${failed}\nRun \`npm run process\` again: it retries just the failures.`;
};

export const processPhotos = async ({
  client,
  bucketName,
  force = false,
  concurrency,
  publish = publishAfterChange,
  stream = process.stdout,
  retry,
  lock,
  recordPath,
}) => {
  // It may work on any album, and would add derivatives to a half-moved one.
  assertNoUnfinishedRename({ recordPath });

  console.log('Listing objects...');
  const objects = await listAllObjects(client, bucketName);
  const presentKeys = new Set(objects.map(o => o.Key));
  const photoKeys = [...logicalPhotoKeys(objects.map(o => o.Key))].sort();
  console.log(`Found ${photoKeys.length} photos`);

  // The original is the richer source, so prefer it. When it is still queued
  // locally, the web derivative carries the EXIF that keepMetadata() kept.
  const exifSourceKey = (key) => (presentKeys.has(key) ? key : webKey(key));
  const shared = { client, bucketName, photoKeys, stream, retry };

  const exifFailures = await processExif({
    ...shared, force, exifSourceKey, lock, concurrency: concurrency ?? EXIF_CONCURRENCY,
  });
  const imageFailures = await processImages({
    ...shared, objects, concurrency: concurrency ?? IMAGE_CONCURRENCY,
  });

  if (exifFailures + imageFailures > 0) {
    console.error(`\nNot publishing: ${holdReason({ exifFailures, imageFailures, force })}`);
    process.exitCode = 1;
    return;
  }

  if (await publish()) console.log('\nAll done!');
};

// ── entry point ───────────────────────────────────────────────────────────────

const main = async () => {
  const args = process.argv.slice(2);
  const { concurrency } = parseConcurrencyFlag(args.filter(arg => arg !== '--force'));

  await processPhotos({
    client: createS3Client(),
    bucketName: getBucketName(),
    force: args.includes('--force'),
    concurrency,
  });
};

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  main().catch(error => {
    console.error('Error:', error.message);
    process.exit(1);
  });
}
