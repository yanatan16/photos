// Do not run this. It copied the photo bucket from R2 to S3 for the move to AWS,
// which finished on 2026-12-24. S3 is the newer side now, and another copy would
// overwrite what has changed there since. It refuses to run while
// PHOTOS_PUBLIC_URL is the live site's address, and is kept only as long as R2 is.
//
// It copies what is missing or changed, checks the result, and only reads R2.
//
//   npm run migrate:copy
//   npm run migrate:copy -- --prune   # also delete from S3 what R2 does not have

import '../env.js';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { createInterface } from 'readline/promises';
import { Readable } from 'stream';
import { pathToFileURL } from 'url';
import { createS3Client, getBucketName } from '../s3client.js';
import { mapWithConcurrency, parseConcurrencyFlag } from '../concurrency.js';
import { createProgressDisplay } from '../progress.js';
import { uploadToS3, contentTypeFor } from '../upload.js';
import { listAllObjects } from '../s3list.js';
import { withRetry } from '../retry.js';
import { createR2Client, getR2BucketName } from './r2client.js';
import { assertBeforeCutover, changedKeys, compareListings, planCopy } from './plan.js';

const DEFAULT_CONCURRENCY = 6;
const PRUNE_COMMAND = 'npm run migrate:copy -- --prune';

// ── one object ────────────────────────────────────────────────────────────────

// A dropped connection can end a stream without an error, and the upload would
// store what had arrived as the whole object. Failing before the stream ends
// means it is never committed.
async function* exactly(chunks, size) {
  let received = 0;
  for await (const chunk of chunks) {
    received += chunk.length;
    yield chunk;
  }
  if (received !== size) {
    throw new Error(`read ${received} of ${size} bytes from R2`);
  }
}

const copyObject = async ({ source, dest, object: { Key, Size }, hooks }) => {
  const request = { Bucket: source.bucketName, Key };
  const head = await withRetry(() => source.client.send(new HeadObjectCommand(request)), hooks.retry);
  let body;

  try {
    await uploadToS3(dest.client, dest.bucketName, {
      key: Key,
      contentType: head.ContentType ?? contentTypeFor(Key),
      createBody: async () => {
        body?.destroy();
        const response = await source.client.send(new GetObjectCommand(request));
        body = response.Body;
        // It can fail before the upload starts reading it. Reading reports the
        // error then; without a listener it would end the process first.
        body.on('error', () => {});
        return Readable.from(exactly(body, Size));
      },
    }, hooks);
  } finally {
    body?.destroy();
  }
};

const copyAll = async ({ source, dest, objects, concurrency, stream, retry }) => {
  const display = createProgressDisplay({
    label: `Copying ${objects.length} object(s) from R2 to S3`,
    items: objects.map(({ Key, Size }) => ({ id: Key, name: Key, totalBytes: Size })),
    stream,
  });

  try {
    const results = await mapWithConcurrency(objects, concurrency, async (object) => {
      const id = object.Key;
      display.startTask(id);

      try {
        await copyObject({
          source,
          dest,
          object,
          hooks: {
            retry,
            onAttemptStart: () => display.updateTask(id, 0),
            onProgress: (loaded) => display.updateTask(id, loaded),
            onRetry: ({ attempt, attempts }) => display.noteTask(id, `retry ${attempt}/${attempts - 1}`),
          },
        });
      } catch (error) {
        display.finishTask(id, { error });
        throw error;
      }

      display.finishTask(id);
    });

    return results.filter(result => result.error);
  } finally {
    display.stop();
  }
};

// ── reporting ─────────────────────────────────────────────────────────────────

const report = (log, title, keys) => {
  if (keys.length === 0) return;
  log(`\n${keys.length} object(s) ${title}:`);
  keys.forEach(key => log(`  ${key}`));
};

const reportFailures = (log, failures) => {
  if (failures.length === 0) return;
  log(`\nFailed to copy ${failures.length} object(s):`);
  failures.forEach(({ item, error }) => log(`  ${item.Key}: ${error.message}`));
};

// ── pruning ───────────────────────────────────────────────────────────────────

// S3 is the newer side since the move, so an extra object is most likely the sole
// copy of something rather than a leftover.
const WHY_EXTRA = 'S3 has been the newer side since the move finished on 2026-12-24. Each was most likely added to S3 since, and is not saved anywhere else in the cloud.';

const askToDelete = async () => {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await prompt.question('Type "yes" to delete them from S3: ');
  } finally {
    prompt.close();
  }
};

const prune = async ({ dest, keys, concurrency, confirm, log }) => {
  report(log, 'in S3 are not in R2', keys);
  log(WHY_EXTRA);

  if ((await confirm()).trim() !== 'yes') {
    log('Nothing deleted.');
    return;
  }

  const results = await mapWithConcurrency(keys, concurrency, (Key) =>
    dest.client.send(new DeleteObjectCommand({ Bucket: dest.bucketName, Key })));

  results.filter(result => result.error)
    .forEach(({ item, error }) => log(`Failed to delete ${item}: ${error.message}`));
  log(`Deleted ${results.filter(result => !result.error).length} object(s).`);
};

// ── the whole run ─────────────────────────────────────────────────────────────

const listBoth = async (source, dest) => {
  const [sources, dests] = await Promise.all([
    listAllObjects(source.client, source.bucketName),
    listAllObjects(dest.client, dest.bucketName),
  ]);

  // Far more likely the wrong bucket than no photos, and pruning against it
  // would delete everything.
  if (sources.length === 0) {
    throw new Error('The R2 listing is empty. Check R2_BUCKET_NAME. Refusing to continue.');
  }
  return { sources, dests };
};

// Returns whether S3 ended up matching R2.
export const migrate = async ({
  source,
  dest,
  publicUrl,
  prune: shouldPrune = false,
  concurrency = DEFAULT_CONCURRENCY,
  isTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  confirm = askToDelete,
  log = console.log,
  stream = process.stdout,
  retry,
}) => {
  assertBeforeCutover(publicUrl);
  // Checked first, rather than after hours of copying.
  if (shouldPrune && !isTerminal) {
    throw new Error('--prune asks for confirmation, so it has to run in a terminal.');
  }

  const before = await listBoth(source, dest);
  const { copy } = planCopy(before.sources, before.dests);
  const failures = await copyAll({ source, dest, objects: copy, concurrency, stream, retry });

  if (shouldPrune) {
    // Listed again, because the copy can take long enough for R2 to change.
    const { sources, dests } = await listBoth(source, dest);
    const keys = planCopy(sources, dests).extra;
    if (keys.length > 0) {
      // Now as well as at the end: they bear on whether to delete anything.
      reportFailures(log, failures);
      await prune({ dest, keys, concurrency, confirm, log });
    }
  }

  const after = await listBoth(source, dest);
  const { missing, differing, extra, reserved } = compareListings(after.sources, after.dests);
  const changed = changedKeys(before.sources, after.sources);

  reportFailures(log, failures);
  report(log, 'missing from S3', missing);
  report(log, 'with a different size in S3', differing);
  report(log, 'changed in R2 during this run, so S3 may have the old version', changed);
  report(log, 'in R2 use a name reserved for the album list, and were not copied', reserved);
  report(log, 'in S3 are not in R2', extra);
  if (extra.length > 0) log(WHY_EXTRA);

  if (missing.length + differing.length + changed.length > 0) log('\nRun `npm run migrate:copy` again to resume.');
  if (extra.length > 0) log(`\nTo delete the extra objects, run \`${PRUNE_COMMAND}\`.`);

  const ok = [failures, missing, differing, changed, reserved, extra].every(list => list.length === 0);
  log(ok
    ? `\nVerified: ${after.sources.length} object(s) in R2 are all in S3 with matching sizes.`
    : '\nS3 does not match R2.');
  // The copy moves objects only; the site reads the published list.
  if (ok) log('Run `npm run publish` to rebuild the live album list.');
  return ok;
};

// ── entry point ───────────────────────────────────────────────────────────────

const main = async () => {
  const { concurrency, rest } = parseConcurrencyFlag(process.argv.slice(2));
  const unknown = rest.filter(arg => arg !== '--prune');
  if (unknown.length > 0) throw new Error(`Unknown argument(s): ${unknown.join(' ')}`);

  const ok = await migrate({
    source: { client: createR2Client(), bucketName: getR2BucketName() },
    dest: { client: createS3Client(), bucketName: getBucketName() },
    publicUrl: process.env.PHOTOS_PUBLIC_URL,
    prune: rest.includes('--prune'),
    concurrency: concurrency ?? DEFAULT_CONCURRENCY,
  });
  if (!ok) process.exitCode = 1;
};

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  main().catch(error => {
    console.error('Error:', error.message);
    process.exit(1);
  });
}
