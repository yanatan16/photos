import './env.js';
import { CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client, getBucketName } from './s3client.js';
import { formatBytes } from './format.js';
import { createPendingQueue, pendingEntriesUnder } from './pendingOriginals.js';
import { listAllObjects } from './s3list.js';
import { assertAlbumSlug, copySource } from './keys.js';
import { invalidateCdn, warnCdnNotCleared } from './cdn.js';
import {
  assertNotRenaming, deleteAlbum, hasAlbumReferences, loadUnfinishedRename, renameAlbum,
} from './albumActions.js';
import { isMissingObject } from './jsonStore.js';
import { publishAfterChange } from './publishList.js';
import { pathToFileURL } from 'url';

// ── subcommands ───────────────────────────────────────────────────────────────

const ls = async (client, bucketName, [prefix = '']) => {
  const objects = await listAllObjects(client, bucketName, prefix);

  if (objects.length === 0) {
    console.log('(no objects found)');
    return;
  }

  for (const obj of objects) {
    const date = obj.LastModified.toISOString().slice(0, 10).padEnd(10);
    const size = formatBytes(obj.Size).padStart(9);
    console.log(`${date}  ${size}  ${obj.Key}`);
  }
  console.log(`\n${objects.length} object${objects.length !== 1 ? 's' : ''}`);
};

// The pending-originals queue is keyed by the original's S3 key, which mv/rm
// of a single file can change or remove underneath it. That is only a warning,
// so a human can re-check the manifest before draining it and writing an
// original back under a now-stale key. Whole albums take their entries along.
const warnIfPending = (queue, key, verb) => {
  let entries;
  try {
    entries = queue.load();
  } catch (error) {
    // The bucket has changed by now, so the publish still has to happen.
    console.warn(`\nWarning: could not check for pending originals. ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const stale = pendingEntriesUnder(entries, key);
  if (stale.length === 0) return;

  console.warn(`\nWarning: ${stale.length} pending original(s) still reference "${key}" after this ${verb}:`);
  for (const entry of stale) console.warn(`  ${entry.key}`);
  console.warn('Re-check .pending-originals.json before running `npm run upload:originals`.');
};

// A failure skips the publish, so what did change is not in the live list.
const warnIfPartial = (changed) => {
  if (changed.length === 0) return;
  console.error('\nThe mv stopped partway, so the live album list may be out of date.'
    + '\nOnce that is fixed, run `npm run publish`.');
};

const clearOrWarn = async (clear, keys) => {
  try {
    await clear(keys);
  } catch (error) {
    warnCdnNotCleared(error);
  }
};

const mvFile = async (client, bucketName, [src, dest], { clear, queue, recordPath }) => {
  for (const key of [src, dest]) assertNotRenaming(key, { recordPath });
  console.log(`${src} → ${dest}`);

  // Old and new keys, for clearing the CDN.
  const changed = [];
  // Cleared even after a partial failure: what did move has changed.
  try {
    await client.send(new CopyObjectCommand({
      Bucket: bucketName,
      CopySource: copySource(bucketName, src),
      Key: dest,
    }));
    // Before the delete, which can fail with the copy already in place.
    changed.push(src, dest);
    await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: src }));
  } catch (error) {
    warnIfPartial(changed);
    throw error;
  } finally {
    await clearOrWarn(clear, changed);
  }

  warnIfPending(queue, src, 'mv');
};

const MV_USAGE = 's3 mv <source> <dest>   (an album needs a new name: two cannot be merged)';

export const mv = async (client, bucketName, [src, dest], {
  clear = invalidateCdn, queue = createPendingQueue(), stores, recordPath, lock, originalsLock,
} = {}) => {
  if (!src || !dest) throw new Error(`Usage: ${MV_USAGE}`);
  assertAlbumSlug(dest);

  const objects = await listAllObjects(client, bucketName, `${src}/`);

  // A rename cut off near its end has moved every photo already.
  const isUnfinishedRename = () => {
    if (src.includes('/')) return false;
    const unfinished = loadUnfinishedRename(recordPath);
    return unfinished?.from === src && unfinished.to === dest;
  };

  if (objects.length === 0 && !isUnfinishedRename()) {
    await mvFile(client, bucketName, [src, dest], { clear, queue, recordPath });
    return;
  }

  if (src.includes('/')) {
    throw new Error(`"${src}" is a folder inside an album. Only a whole album or a single file can be moved.`);
  }

  console.log(`Renaming album "${src}" → "${dest}" (${objects.length} objects)`);
  const { cdnError } = await renameAlbum({
    client, bucketName, from: src, to: dest, queue, stores, clear, recordPath, lock, originalsLock,
  });
  if (cdnError) warnCdnNotCleared(cdnError);
};

const objectExists = async (client, bucketName, key) => {
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
    return true;
  } catch (error) {
    if (isMissingObject(error)) return false;
    throw error;
  }
};

const rmFile = async (client, bucketName, key, { clear, queue, recordPath }) => {
  assertNotRenaming(key, { recordPath });
  console.log(`Removing ${key}`);
  await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }));
  await clearOrWarn(clear, [key]);
  warnIfPending(queue, key, 'rm');
};

export const rm = async (client, bucketName, [key], {
  clear = invalidateCdn, queue = createPendingQueue(), stores, recordPath, lock, originalsLock,
} = {}) => {
  if (!key) throw new Error('Usage: s3 rm <key>');

  const objects = await listAllObjects(client, bucketName, `${key}/`);

  // A delete cut off near its end has removed every photo already. A root file
  // is ruled out first, as it may be the damaged one that this looks in.
  const isUnfinishedDelete = async () =>
    !key.includes('/')
    && !(await objectExists(client, bucketName, key))
    && hasAlbumReferences({ slug: key, queue, stores });

  if (objects.length === 0 && !(await isUnfinishedDelete())) {
    await rmFile(client, bucketName, key, { clear, queue, recordPath });
    return;
  }

  console.log(`Removing album "${key}" (${objects.length} objects)`);
  const { cdnError } = await deleteAlbum({
    client, bucketName, slug: key, queue, stores, clear, recordPath, lock, originalsLock,
  });
  if (cdnError) warnCdnNotCleared(cdnError);
};

// ── dispatch ──────────────────────────────────────────────────────────────────

const COMMANDS = { ls, mv, rm };

const run = async () => {
  const [subcommand, ...args] = process.argv.slice(2);
  const handler = COMMANDS[subcommand];

  if (!handler) {
    const names = Object.keys(COMMANDS).join(' | ');
    throw new Error(`Usage: s3 <${names}> [args]\n\n  s3 ls [prefix]\n  ${MV_USAGE}\n  s3 rm <key>`);
  }

  const client = createS3Client();
  const bucketName = getBucketName();

  await handler(client, bucketName, args);

  // Here rather than in mv and rm, so that they stay about the bucket alone.
  if (handler !== ls) await publishAfterChange();
};

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  run().catch(err => {
    console.error('Error:', err.message);
    process.exit(1);
  });
}
