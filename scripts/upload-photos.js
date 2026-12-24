import { readFile } from 'fs/promises';
import { basename, resolve } from 'path';
import { createS3Client, getBucketName } from './s3client.js';
import { mapWithConcurrency, parseConcurrencyFlag } from './concurrency.js';
import { createProgressDisplay } from './progress.js';
import { makeThumbnail, makeWebSized } from './derivatives.js';
import { uploadToS3 } from './upload.js';
import { thumbnailKey, webKey, logicalPhotoKeys, assertAlbumSlug } from './keys.js';
import { clearCdn } from './cdn.js';
import { createPendingQueue } from './pendingOriginals.js';
import { listAlbumKeys } from './s3list.js';
import { withRetry } from './retry.js';
import { parseExif } from './exif.js';
import { loadExifCache, updateExifCache } from './exifStore.js';
import { publishAfterChange } from './publishList.js';
import {
  expandPaths,
  partitionCandidates,
  needsUpload,
  assertNoKeyCollisions,
} from './candidates.js';

// ── constants ─────────────────────────────────────────────────────────────────

const DEFAULT_CONCURRENCY = 6;

const BOOLEAN_FLAGS = ['--force', '--deploy'];

const USAGE = 'Usage: node scripts/upload-photos.js [--concurrency N] [--force] [--deploy] <album> <path1> [path2 ...]';

// ── argument handling ─────────────────────────────────────────────────────────

const takeBooleanFlags = (args) => ({
  set: new Set(args.filter(arg => BOOLEAN_FLAGS.includes(arg))),
  rest: args.filter(arg => !BOOLEAN_FLAGS.includes(arg)),
});

export const parseArgs = (args) => {
  const { set, rest: withoutFlags } = takeBooleanFlags(args);
  const { concurrency, rest } = parseConcurrencyFlag(withoutFlags);
  if (rest.length < 2) throw new Error(USAGE);

  const [folder, ...paths] = rest;
  return {
    folder,
    paths,
    concurrency: concurrency ?? DEFAULT_CONCURRENCY,
    force: set.has('--force'),
    deploy: set.has('--deploy'),
  };
};

// ── upload ────────────────────────────────────────────────────────────────────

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

const uploadPhoto = async (client, bucketName, item, hooks) => {
  const original = await readFile(item.filePath);

  hooks.onNote('resizing');
  // Read from the whole original on disk: a richer source than the 128KB range
  // read process.js falls back to, and it costs nothing here — the bytes are
  // already in hand.
  const [thumbnail, web, exif] = await Promise.all([
    makeThumbnail(original),
    makeWebSized(original),
    parseExif(original),
  ]);

  hooks.onTotal(thumbnail.length + web.length);
  hooks.onNote('uploading');

  const track = createByteTracker(hooks.onProgress);
  const send = (which, key, body) => uploadToS3(client, bucketName, {
    key,
    contentType: 'image/jpeg',
    createBody: () => body,
  }, {
    onProgress: track(which),
    onRetry: ({ attempt, attempts }) => {
      track(which)(0);
      hooks.onNote(`retry ${attempt}/${attempts - 1}`);
    },
  });

  // Sequential, not Promise.all: `logicalPhotoKeys` (keys.js) treats a `.web/`
  // key as proof the photo exists but deliberately does NOT treat a thumbnail
  // alone as such (see `logicalPhotoKeys does not invent a photo from a
  // thumbnail alone` in keys.test.js). Uploading the thumbnail first means a
  // partial failure can only ever leave an invisible thumbnail orphan, never
  // a half-published photo.
  await send('thumbnail', thumbnailKey(item.key), thumbnail);
  await send('web', webKey(item.key), web);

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
const cacheExif = async (exifByKey) => {
  const count = Object.keys(exifByKey).length;
  if (count === 0) return true;

  try {
    await withRetry(() => updateExifCache(cache => ({ ...cache, ...exifByKey })));
    console.log(`EXIF cached for ${count} photo(s).`);
    return true;
  } catch (error) {
    // The photos are already in S3, so this is not worth failing the upload
    // over — process.js exists to backfill exactly this.
    console.error(`\nEXIF cache not saved: ${error.message}`);
    console.error('The photos uploaded fine — run `npm run process` to backfill their EXIF.');
    process.exitCode = 1;
    return false;
  }
};

// ── publish ───────────────────────────────────────────────────────────────────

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
    // An empty entry counts: it records a photo that has no EXIF to find.
    const missing = [...logicalPhotoKeys([...presentKeys])]
      .filter(key => exifCache[key] === undefined).length;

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

export const publishIfComplete = async ({ listKeys, loadCache, publish = publishAfterChange, ...outcome }) => {
  let check;
  try {
    const [presentKeys, exifCache] = await Promise.all([listKeys(), loadCache()]);
    check = { presentKeys, exifCache };
  } catch (checkError) {
    check = { checkError };
  }

  const skip = publishSkipReason({ ...outcome, ...check });
  if (skip) {
    console.error(`\nNot publishing: ${skip}`);
    process.exitCode = 1;
    return;
  }

  await publish();
};

// ── report ────────────────────────────────────────────────────────────────────

// A queue damaged during the run is reported last, so that it cannot hide the
// failures or keep the album from being published.
export const reportUpload = async ({ failures, queue, publish }) => {
  let queueError;
  try {
    console.log(`${queue.load().length} original(s) queued — run \`npm run upload:originals\` on fast wifi.`);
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

  await publish();

  if (queueError) {
    console.error(`\nError: ${queueError.message}`);
    process.exitCode = 1;
  }
};

// ── selection ─────────────────────────────────────────────────────────────────

// Which candidates S3 does not already have (or has queued locally). `--force`
// skips the listing entirely rather than listing and ignoring the result —
// the filter is the listing's only consumer.
const selectPending = async (client, bucketName, folder, candidates, queuedKeys, force) => {
  if (force) {
    console.log(`--force: uploading all ${candidates.length} photo(s)`);
    return candidates;
  }

  const presentKeys = await listAlbumKeys(client, bucketName, folder);
  const pending = candidates.filter(candidate => needsUpload(presentKeys, queuedKeys, candidate.key));

  console.log(`${candidates.length - pending.length} already uploaded — skipping.`);
  return pending;
};

// ── main ──────────────────────────────────────────────────────────────────────

const run = async () => {
  const { folder, paths, concurrency, force, deploy } = parseArgs(process.argv.slice(2));
  // Still accepted so that old habits and shell history keep working.
  if (deploy) console.log('--deploy is no longer needed: uploads publish on their own.');

  assertAlbumSlug(folder);

  const { files: foundFiles, skipped } = partitionCandidates(expandPaths(paths));
  for (const note of skipped) console.warn(`Skipped: ${note}`);

  // `upload album dir dir/a.jpg` names the same file two ways; dedupe so it's
  // read, resized, and uploaded once instead of twice.
  const files = [...new Set(foundFiles)];

  const candidates = files.map(filePath => ({
    filePath,
    key: `${folder}/${basename(filePath)}`,
  }));
  // Before any network work: two files claiming one key would overwrite each
  // other, and the second run would then call both of them already uploaded.
  assertNoKeyCollisions(candidates);
  console.log(`${candidates.length} photo(s) found.`);

  // No publish here: the paths matched nothing at all, which is a typo far more
  // often than it is an instruction to publish.
  if (candidates.length === 0) {
    console.log('No photos found.');
    return;
  }

  const client = createS3Client();
  const bucketName = getBucketName();

  const publishAlbum = (outcome) => publishIfComplete({
    ...outcome,
    listKeys: () => listAlbumKeys(client, bucketName, folder),
    loadCache: () => loadExifCache(),
  });

  // Built up front — a local file read with no network cost — so selectPending
  // can treat a queued original as accounted-for even though it hasn't hit S3.
  const queue = createPendingQueue();
  const queuedKeys = new Set(queue.load().map(entry => entry.key));

  const pending = await selectPending(client, bucketName, folder, candidates, queuedKeys, force);
  if (pending.length === 0) {
    console.log('Everything is already uploaded.');
    // Still publishes: a previous run may have uploaded everything and then
    // failed to publish, and re-running the command should put that right
    // without --force faking new work.
    await publishAlbum({ failureCount: 0 });
    return;
  }

  const items = pending.map(candidate => ({
    id: candidate.filePath,
    filePath: candidate.filePath,
    name: basename(candidate.filePath),
    key: candidate.key,
    // Byte totals arrive after the resize — the original's size on disk is not
    // a quantity this script uploads any more.
    totalBytes: null,
  }));

  const display = createProgressDisplay({
    label: `Uploading ${items.length} photo(s) to ${folder}/`,
    items,
  });

  let results;
  try {
    results = await mapWithConcurrency(items, concurrency, async (item) => {
      display.startTask(item.id);

      let exif;
      try {
        exif = await uploadPhoto(client, bucketName, item, {
          onNote: (note) => display.noteTask(item.id, note),
          onTotal: (total) => display.setTaskTotal(item.id, total),
          onProgress: (loaded) => display.updateTask(item.id, loaded),
        });
        // Queued only after both derivatives land. A photo whose images failed
        // is one to re-run whole, not one to leave queued with nothing in S3.
        await queue.add({ localPath: resolve(item.filePath), key: item.key });
      } catch (error) {
        display.finishTask(item.id, { error });
        throw error;
      }

      display.finishTask(item.id);
      return { key: item.key, exif };
    });
  } finally {
    display.stop();
  }

  // Without --force only incomplete photos are sent. One that has just one of its
  // derivatives has both sent again, but from the same photo, so an old copy in
  // the CDN does no harm. Failed photos are included because one of their
  // derivatives may have been replaced before the failure.
  if (force) {
    await clearCdn(items.flatMap(item => [thumbnailKey(item.key), webKey(item.key)]));
  }

  const failures = results.filter(result => result.error);
  console.log(`\n${results.length - failures.length}/${results.length} uploaded to ${folder}/`);

  const exifSaved = await cacheExif(exifFromResults(results));

  await reportUpload({
    failures,
    queue,
    publish: () => publishAlbum({ failureCount: failures.length, exifSaved }),
  });
};

const isEntryPoint = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  run().catch(error => {
    console.error('Error:', error.message);
    process.exit(1);
  });
}
