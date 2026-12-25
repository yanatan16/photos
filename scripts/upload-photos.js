import './env.js';
import { basename } from 'path';
import { createS3Client, getBucketName } from './s3client.js';
import { parseConcurrencyFlag } from './concurrency.js';
import { createHookedDisplay } from './progress.js';
import { assertAlbumSlug } from './keys.js';
import { assertNotRenaming } from './albumActions.js';
import { warnCdnNotCleared } from './cdn.js';
import { createPendingQueue } from './pendingOriginals.js';
import { listAlbumKeys } from './s3list.js';
import { publishAfterChange } from './publishList.js';
import { uploadPhotos, checkAndPublish } from './uploadPhotos.js';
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

// ── publish ───────────────────────────────────────────────────────────────────

export const publishIfComplete = async ({ publish = publishAfterChange, ...options }) => {
  const { reason } = await checkAndPublish({ ...options, publish });
  if (reason) {
    console.error(`\nNot publishing: ${reason}`);
    process.exitCode = 1;
  }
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

  try {
    await publish();
  } finally {
    if (queueError) {
      console.error(`\nError: ${queueError.message}`);
      process.exitCode = 1;
    }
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
  assertNotRenaming(folder);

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

  const publishAlbum = (outcome) => publishIfComplete({ ...outcome, client, bucketName, album: folder });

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

  const display = createHookedDisplay({
    label: `Uploading ${items.length} photo(s) to ${folder}/`,
    items,
  });

  let outcome;
  try {
    outcome = await uploadPhotos({
      client,
      bucketName,
      items,
      queue,
      concurrency,
      // Without --force only incomplete photos are sent. One that has just one of
      // its derivatives has both sent again, but from the same photo, so an old
      // copy in the CDN does no harm.
      replacedKeys: new Set(force ? items.map(item => item.key) : []),
      hooks: display.hooks,
    });
  } finally {
    display.stop();
  }

  const { results, exifSaved, exifError, cdnError } = outcome;
  if (cdnError) warnCdnNotCleared(cdnError);
  const failures = results.filter(result => result.error);
  const uploaded = results.length - failures.length;
  console.log(`\n${uploaded}/${results.length} uploaded to ${folder}/`);

  if (!exifSaved) {
    console.error(`\nEXIF cache not saved: ${exifError.message}`);
    console.error('The photos uploaded fine — run `npm run process` to backfill their EXIF.');
    process.exitCode = 1;
  } else if (uploaded > 0) {
    console.log(`EXIF cached for ${uploaded} photo(s).`);
  }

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
