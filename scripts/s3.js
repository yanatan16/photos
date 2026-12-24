import { CopyObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createS3Client, getBucketName } from './s3client.js';
import { formatBytes } from './format.js';
import { createPendingQueue, pendingEntriesUnder } from './pendingOriginals.js';
import { listAllObjects } from './s3list.js';
import { assertAlbumSlug } from './keys.js';
import { clearCdn } from './cdn.js';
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
// can change or remove underneath it. Remapping the queue is out of scope —
// this only surfaces a warning so a human can re-check the manifest before
// draining it and writing an original back under a now-stale key.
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
const warnIfPartial = (changed, verb) => {
  if (changed.length === 0) return;
  console.error(`\nThe ${verb} stopped partway, so the live album list may be out of date.`
    + '\nOnce that is fixed, run `npm run publish`.');
};

// CopySource is sent as a header, so it has to arrive URL-encoded.
const copySource = (bucketName, key) =>
  `${bucketName}/${key.split('/').map(encodeURIComponent).join('/')}`;

export const mv = async (client, bucketName, [src, dest], clear = clearCdn, queue = createPendingQueue()) => {
  if (!src || !dest) throw new Error('Usage: s3 mv <source> <dest>');
  assertAlbumSlug(dest);

  // Old and new keys of everything that moved, for clearing the CDN.
  const changed = [];

  const moveOne = async (srcKey, destKey) => {
    await client.send(new CopyObjectCommand({
      Bucket: bucketName,
      CopySource: copySource(bucketName, srcKey),
      Key: destKey,
    }));
    // Before the delete, which can fail with the copy already in place.
    changed.push(srcKey, destKey);
    await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: srcKey }));
  };

  // Cleared even after a partial failure: what did move has changed.
  try {
    const albumObjects = await listAllObjects(client, bucketName, `${src}/`);

    if (albumObjects.length > 0) {
      console.log(`Renaming album "${src}" → "${dest}" (${albumObjects.length} objects)`);
      for (const obj of albumObjects) {
        const destKey = dest + obj.Key.slice(src.length);
        process.stdout.write(`  ${obj.Key} → ${destKey} ... `);
        await moveOne(obj.Key, destKey);
        console.log('done');
      }
    } else {
      console.log(`${src} → ${dest}`);
      await moveOne(src, dest);
    }
  } catch (error) {
    warnIfPartial(changed, 'mv');
    throw error;
  } finally {
    await clear(changed);
  }

  warnIfPending(queue, src, 'mv');
};

export const rm = async (client, bucketName, [key], clear = clearCdn, queue = createPendingQueue()) => {
  if (!key) throw new Error('Usage: s3 rm <key>');

  const removed = [];
  const removeOne = async (objectKey) => {
    await client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: objectKey }));
    removed.push(objectKey);
  };

  try {
    const albumObjects = await listAllObjects(client, bucketName, `${key}/`);

    if (albumObjects.length > 0) {
      console.log(`Removing album "${key}" (${albumObjects.length} objects)`);
      for (const obj of albumObjects) {
        process.stdout.write(`  ${obj.Key} ... `);
        await removeOne(obj.Key);
        console.log('done');
      }
    } else {
      console.log(`Removing ${key}`);
      await removeOne(key);
    }
  } catch (error) {
    warnIfPartial(removed, 'rm');
    throw error;
  } finally {
    await clear(removed);
  }

  warnIfPending(queue, key, 'rm');
};

// ── dispatch ──────────────────────────────────────────────────────────────────

const COMMANDS = { ls, mv, rm };

const run = async () => {
  const [subcommand, ...args] = process.argv.slice(2);
  const handler = COMMANDS[subcommand];

  if (!handler) {
    const names = Object.keys(COMMANDS).join(' | ');
    throw new Error(`Usage: s3 <${names}> [args]\n\n  s3 ls [prefix]\n  s3 mv <source> <dest>\n  s3 rm <key>`);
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
