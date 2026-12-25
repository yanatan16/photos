import './env.js';
import { pathToFileURL } from 'url';
import { createS3Client, getBucketName } from './s3client.js';
import { parseConcurrencyFlag } from './concurrency.js';
import { createHookedDisplay } from './progress.js';
import { warnCdnNotCleared } from './cdn.js';
import { RECORD_PATH, assertNoUnfinishedRename } from './albumActions.js';
import { createPendingQueue } from './pendingOriginals.js';
import { lockOriginals, uploadOriginals } from './uploadOriginals.js';

// ── constants ─────────────────────────────────────────────────────────────────

const DEFAULT_CONCURRENCY = 6;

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

const drain = async ({ queue, concurrency, upload }) => {
  let display;
  const hooks = {
    onPlan: ({ dropped }) => {
      for (const entry of dropped) {
        console.warn(`Dropping ${entry.key} — no longer at ${entry.localPath}`);
      }
    },
    // Not made sooner, so that a failed listing is not reported under a heading
    // that says the upload has begun.
    onUploads: (items) => {
      display = createHookedDisplay({ label: `Uploading ${items.length} original(s)`, items });
      return display.hooks;
    },
  };

  let results;
  let cdnError;
  try {
    ({ results, cdnError } = await upload({
      queue,
      concurrency: concurrency ?? DEFAULT_CONCURRENCY,
      hooks,
    }));
  } finally {
    display?.stop();
  }
  if (cdnError) warnCdnNotCleared(cdnError);

  if (results.length === 0) {
    console.log('Nothing left to upload.');
    return;
  }

  const failures = results.filter(result => result.error);
  console.log(`\n${results.length - failures.length}/${results.length} original(s) uploaded.`);
  reportPending({ failures, queue });
};

// No defaults, so that a test which forgets one does not reach the real thing.
export const uploadPending = async ({ queue, lock, recordPath, concurrency, upload }) => {
  if (queue.load().length === 0) {
    console.log('No originals pending.');
    return;
  }

  const release = await lock().catch((error) => {
    throw new Error(`Originals are already being uploaded, or a photo or album is being renamed or deleted. Try again when that is done.\n${error.message}`, { cause: error });
  });
  try {
    // Only now: no rename can begin while the lock is held.
    assertNoUnfinishedRename({ recordPath });
    await drain({ queue, concurrency, upload });
  } finally {
    release();
  }
};

const run = async () => {
  const { concurrency } = parseConcurrencyFlag(process.argv.slice(2));
  await uploadPending({
    queue: createPendingQueue(),
    lock: lockOriginals,
    recordPath: RECORD_PATH,
    concurrency,
    // The bucket is not looked up unless needed: dropping missing files needs none.
    upload: (options) => uploadOriginals({ client: createS3Client(), bucketName: getBucketName, ...options }),
  });
};

// ── entry point ───────────────────────────────────────────────────────────────

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  run().catch(error => {
    console.error('Error:', error.message);
    process.exit(1);
  });
}
