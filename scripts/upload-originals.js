import { createReadStream, statSync } from 'fs';
import { basename } from 'path';
import { pathToFileURL } from 'url';
import { createS3Client, getBucketName } from './s3client.js';
import { mapWithConcurrency, parseConcurrencyFlag } from './concurrency.js';
import { createProgressDisplay } from './progress.js';
import { uploadToS3, contentTypeFor } from './upload.js';
import { createPendingQueue } from './pendingOriginals.js';
import { listAlbumKeys } from './s3list.js';
import { clearCdn } from './cdn.js';

// ── constants ─────────────────────────────────────────────────────────────────

const DEFAULT_CONCURRENCY = 6;

// ── filesystem ────────────────────────────────────────────────────────────────

// One stat decides both existence and size. Checking them separately leaves a
// window where a file can vanish between the two calls, and an ENOENT there
// would throw out of the batch instead of being handled as a missing entry.
const sizeOf = (path) => {
  try {
    return statSync(path).size;
  } catch {
    return null;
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

// ── report ────────────────────────────────────────────────────────────────────

// A queue damaged during the run is reported last, so that it cannot hide the
// failures.
export const reportPending = ({ failures, queue }) => {
  let queueError;
  try {
    console.log(`${queue.load().length} still pending.`);
  } catch (error) {
    queueError = error;
  }

  if (failures.length > 0) {
    console.error('\nFailed:');
    for (const failure of failures) {
      console.error(`  ${failure.item.key}: ${failure.error.message}`);
    }
    process.exitCode = 1;
  }

  if (queueError) {
    console.error(`\nError: ${queueError.message}`);
    process.exitCode = 1;
  }
};

// ── main ──────────────────────────────────────────────────────────────────────

const run = async () => {
  const { concurrency } = parseConcurrencyFlag(process.argv.slice(2));
  const queue = createPendingQueue();
  const pending = queue.load();

  if (pending.length === 0) {
    console.log('No originals pending.');
    return;
  }

  const stated = pending.map(entry => ({ entry, size: sizeOf(entry.localPath) }));
  const missing = stated.filter(({ size }) => size === null).map(({ entry }) => entry);
  const ready = stated.filter(({ size }) => size !== null);

  // A moved or deleted original will never upload. Report it once and drop it
  // rather than re-reporting it on every future run.
  for (const entry of missing) {
    console.warn(`Dropping ${entry.key} — no longer at ${entry.localPath}`);
    await queue.remove(entry.key);
  }

  if (ready.length === 0) {
    console.log('Nothing left to upload.');
    return;
  }

  const client = createS3Client();
  const bucketName = getBucketName();

  const items = ready.map(({ entry, size }) => ({
    id: entry.key,
    key: entry.key,
    localPath: entry.localPath,
    name: basename(entry.localPath),
    totalBytes: size,
  }));

  const presentKeys = await listPresentKeys(client, bucketName, items.map(item => item.key));
  // Noted as each transfer lands: a task can still fail afterwards, on the
  // queue write, with the object already replaced.
  const uploadedKeys = [];

  const display = createProgressDisplay({
    label: `Uploading ${items.length} original(s)`,
    items,
  });

  let results;
  try {
    results = await mapWithConcurrency(items, concurrency ?? DEFAULT_CONCURRENCY, async (item) => {
      display.startTask(item.id);

      try {
        await uploadToS3(client, bucketName, {
          key: item.key,
          contentType: contentTypeFor(item.localPath),
          createBody: () => createReadStream(item.localPath),
        }, {
          onAttemptStart: () => display.updateTask(item.id, 0),
          onProgress: (loaded) => display.updateTask(item.id, loaded),
          onRetry: ({ attempt, attempts }) => {
            display.updateTask(item.id, 0);
            display.noteTask(item.id, `retry ${attempt}/${attempts - 1}`);
          },
        });

        uploadedKeys.push(item.key);

        // Removed one at a time as each lands, so Ctrl-C leaves an accurate
        // manifest and a re-run resumes instead of restarting.
        try {
          await queue.remove(item.key);
        } catch (error) {
          // The upload itself succeeded — a failure here is the manifest write,
          // not the transfer, and must not be reported as an upload failure.
          throw new Error(`uploaded, but failed to update the queue: ${error.message}`);
        }
      } catch (error) {
        display.finishTask(item.id, { error });
        throw error;
      }

      display.finishTask(item.id);
    });
  } finally {
    display.stop();
  }

  await clearCdn(replacedKeys(uploadedKeys, presentKeys));

  const failures = results.filter(result => result.error);
  console.log(`\n${results.length - failures.length}/${results.length} original(s) uploaded.`);
  reportPending({ failures, queue });
};

// ── entry point ───────────────────────────────────────────────────────────────

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  run().catch(error => {
    console.error('Error:', error.message);
    process.exit(1);
  });
}
