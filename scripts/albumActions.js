import { linkSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { CopyObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { assertNewSlug } from './albumNames.js';
import { invalidateCdn } from './cdn.js';
import { mapWithConcurrency } from './concurrency.js';
import { createFileLock } from './fileLock.js';
import { copySource } from './keys.js';
import { listAllObjects } from './s3list.js';
import { createPendingQueue } from './pendingOriginals.js';
import { loadFavorites, updateFavorites } from './favoritesStore.js';
import { loadCovers, updateCovers } from './coversStore.js';
import { loadLensOverrides, updateLensOverrides } from './lensOverridesStore.js';
import { loadExifCache, updateExifCache } from './exifStore.js';
import { lockOriginals } from './uploadOriginals.js';

// Shared by the s3 command and the admin server, which runs for a long time:
// nothing here prints, exits, sets the exit code or publishes.

const CONCURRENCY = 8;

// Each pass picks up what another program added during the one before. This many
// means something keeps adding.
const MAX_PASSES = 10;

export const RECORD_PATH = fileURLToPath(new URL('../.admin-rename.json', import.meta.url));

const STORES = {
  favorites: { load: loadFavorites, update: updateFavorites },
  covers: { load: loadCovers, update: updateCovers },
  lensOverrides: { load: loadLensOverrides, update: updateLensOverrides },
  exif: { load: loadExifCache, update: updateExifCache },
};

// ── one action at a time ──────────────────────────────────────────────────────

const LOCK_PATH = fileURLToPath(new URL('../.album-action.lock', import.meta.url));

// Refused rather than queued: a second one is most likely a double click, and
// what it was asked to do may no longer make sense after the first.
export const lockAlbumActions = createFileLock({ path: LOCK_PATH, timeoutMs: 0 });

// One message for both locks: a whole-album action elsewhere holds them both, so
// it is the first that refuses.
const acquire = async (lock) => {
  try {
    return await lock();
  } catch (error) {
    if (error.code !== 'ELOCKED') throw error;
    throw new Error('Another album is being renamed or deleted, a photo is being deleted, or originals are being '
      + `uploaded, so nothing was changed. Try again when that is done.\n${error.message}`, { cause: error });
  }
};

// Runs a whole-album action holding both locks, from the first check to the last
// change, because it trusts what it checked at the start. An original already on
// its way could otherwise land under the old name, or in a deleted album.
//
// Every program takes its locks in this order, never the other way around:
// originals, then album action, then the edit or the queue lock. Those last two
// are never held together.
const whileLocked = async ({ lock = lockAlbumActions, originalsLock = lockOriginals }, action) => {
  const releaseOriginals = await acquire(originalsLock);
  try {
    return await whileAlbumLocked(lock, action);
  } finally {
    releaseOriginals();
  }
};

const whileAlbumLocked = async (lock, action) => {
  const release = await acquire(lock);
  try {
    return await action();
  } finally {
    release();
  }
};

// ── the record of a rename under way ──────────────────────────────────────────

// null when no rename is unfinished. A damaged record is not ignored: it means
// that some album is half moved.
export const loadUnfinishedRename = (path = RECORD_PATH) => {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const { from, to } = JSON.parse(text);
    if (!from || !to) throw new Error('it does not name two albums');
    return { from, to };
  } catch (error) {
    throw new Error(`The record of an unfinished rename at ${path} is damaged: ${error.message}. Repair it by hand.`);
  }
};

const unfinishedError = ({ from, to }) =>
  new Error(`The rename of "${from}" to "${to}" is unfinished. Finish it first, by doing that rename again.`);

// Linked into place, which is all or nothing, and fails if another program has
// just started a rename.
const saveRecord = (path, record) => {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(record));
    linkSync(temporary, path);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw unfinishedError(loadUnfinishedRename(path) ?? record);
  } finally {
    rmSync(temporary, { force: true });
  }
};

const albumOf = (key) => key.split('/')[0];

// For anything about to change an album or a photo. While a rename is
// unfinished, its album is under two names: a change made to one could be lost
// when the rename is finished, and a delete could remove the only copy.
export const assertNotRenaming = (slugOrKey, { recordPath } = {}) => {
  const unfinished = loadUnfinishedRename(recordPath);
  if (unfinished && [unfinished.from, unfinished.to].includes(albumOf(slugOrKey))) throw unfinishedError(unfinished);
};

// For what works on every album at once.
export const assertNoUnfinishedRename = ({ recordPath } = {}) => {
  const unfinished = loadUnfinishedRename(recordPath);
  if (unfinished) throw unfinishedError(unfinished);
};

// ── keys and metadata ─────────────────────────────────────────────────────────

// True for photo keys, and for the bare slug that covers are kept under. The
// slash keeps `fall` from matching `fall-2`.
const inAlbum = (slug) => (key) => key === slug || key.startsWith(`${slug}/`);

const renamer = (from, to) => (key) => to + key.slice(from.length);

const dropFromList = (list, slug) => {
  const kept = list.filter(key => !inAlbum(slug)(key));
  return kept.length === list.length ? list : kept;
};

const dropFromMap = (map, slug) => {
  const entries = Object.entries(map);
  const kept = entries.filter(([key]) => !inAlbum(slug)(key));
  return kept.length === entries.length ? map : Object.fromEntries(kept);
};

const dropMetadata = async (stores, slug) => {
  await stores.favorites.update(favorites => dropFromList(favorites, slug));
  for (const store of [stores.covers, stores.lensOverrides, stores.exif]) {
    await store.update(map => dropFromMap(map, slug));
  }
};

// Gives the new keys what the old ones have, and keeps the old ones: until the
// photos have moved, either name may be the one that is shown.
//
// Whatever is already under a new key is newer, and stays. The exception is a
// value this same run put there, which follows a later change under the old key.
// `carried` holds those, by new key.
const carryList = (list, from, to, carried) => {
  const present = new Set(list);
  const next = list.flatMap((key) => {
    const newKey = renamer(from, to)(key);
    if (!inAlbum(from)(key) || present.has(newKey) || carried.has(newKey)) return [key];
    carried.set(newKey, true);
    return [key, newKey];
  });
  return next.length === list.length ? list : next;
};

const carryMap = (map, from, to, carried) => {
  const added = {};
  for (const [key, value] of Object.entries(map)) {
    if (!inAlbum(from)(key)) continue;
    const newKey = renamer(from, to)(key);
    const current = Object.hasOwn(map, newKey) ? JSON.stringify(map[newKey]) : undefined;
    const text = JSON.stringify(value);
    if (current === text || current !== carried.get(newKey)) continue;
    added[newKey] = value;
    carried.set(newKey, text);
  }
  return Object.keys(added).length === 0 ? map : { ...map, ...added };
};

const createMetadataMove = (stores, from, to) => {
  const moves = [
    [stores.favorites, carryList, dropFromList],
    [stores.covers, carryMap, dropFromMap],
    [stores.lensOverrides, carryMap, dropFromMap],
    [stores.exif, carryMap, dropFromMap],
  ].map(([store, carry, drop]) => {
    const carried = new Map();
    return { store, drop, carry: (data) => carry(data, from, to, carried) };
  });

  return {
    carry: async () => {
      for (const { store, carry } of moves) await store.update(carry);
    },
    // Carries once more in the same edit: an upload to the old name saves its
    // EXIF last, perhaps after its photos were moved.
    finish: async () => {
      for (const { store, carry, drop } of moves) await store.update(data => drop(carry(data), from));
    },
  };
};

// ── queue ─────────────────────────────────────────────────────────────────────

const isWaitingFor = (slug) => ({ key }) => key.startsWith(`${slug}/`);

// The local file stays where it is. New entries go at the end of the queue, so
// when both names have one for a photo, the later is the newer original.
const rekeyQueue = (queue, from, to) => queue.update((entries) => {
  if (!entries.some(isWaitingFor(from))) return entries;
  const moved = entries.map(entry =>
    (isWaitingFor(from)(entry) ? { ...entry, key: renamer(from, to)(entry.key) } : entry));
  const lastIndex = new Map(moved.map(({ key }, index) => [key, index]));
  return moved.filter((entry, index) => !isWaitingFor(to)(entry) || lastIndex.get(entry.key) === index);
});

// ── objects ───────────────────────────────────────────────────────────────────

const forEachObject = async (objects, work) => {
  const outcomes = await mapWithConcurrency(objects, CONCURRENCY, work);
  const failed = outcomes.find(({ error }) => error);
  if (failed) throw failed.error;
};

const deleteObjects = (client, bucketName, objects) => forEachObject(objects, ({ Key }) =>
  client.send(new DeleteObjectCommand({ Bucket: bucketName, Key })));

const versionOf = ({ Size, LastModified, ETag }) => `${Size} ${LastModified.getTime()} ${ETag}`;

const isMultipart = ({ ETag }) => /-\d+"?$/.test(ETag);

// What an object already under the new name is to the one under the old name.
// Not judged by date: a photo uploaded to the new name is newer too, and the old
// one, never copied, would then be deleted.
//
// An ETag is a hash of the content, except that an object uploaded in parts, as
// a large original is, gets a hash of its parts. Its copy, written whole, has a
// plain one that cannot be compared. An uploaded photo of that size would have
// come in parts as well, so a plain ETag there does mark a copy. It is still
// copied again, rather than trusted on its size alone.
const compare = (source, target) => {
  if (!target) return 'missing';
  if (source.Size !== target.Size) return 'different';
  if (source.ETag === target.ETag) return 'copied';
  return isMultipart(source) && !isMultipart(target) ? 'unproven' : 'different';
};

// Moves everything out of `from`, running `afterCopy` between the copies and the
// deletes. An object is deleted only if the version now under the old name is
// one that the new name has.
const moveObjects = async ({ client, bucketName, from, to, afterCopy }) => {
  const newKeyOf = renamer(from, to);
  const list = (slug) => listAllObjects(client, bucketName, `${slug}/`);
  // Old key → the version of it that the new name has.
  const moved = new Map();
  const isMoved = (object) => moved.get(object.Key) === versionOf(object);

  let source = await list(from);
  for (let pass = 1; source.length > 0; pass += 1) {
    if (pass > MAX_PASSES) throw new Error(`Something keeps adding photos to "${from}".`);

    // What this run copied is its own to copy over. Anything else may be an
    // earlier run's copy, or another photo that must not be lost.
    const target = new Map((await list(to)).map(object => [object.Key, object]));
    for (const object of source.filter(({ Key }) => !moved.has(Key))) {
      const newKey = newKeyOf(object.Key);
      const found = compare(object, target.get(newKey));
      if (found === 'different') {
        throw new Error(`"${object.Key}" and "${newKey}" differ, so neither was changed. `
          + 'Move one of them out of both albums in the S3 console.');
      }
      if (found === 'copied') moved.set(object.Key, versionOf(object));
    }

    await forEachObject(source.filter(object => !isMoved(object)), async (object) => {
      await client.send(new CopyObjectCommand({
        Bucket: bucketName,
        CopySource: copySource(bucketName, object.Key),
        Key: newKeyOf(object.Key),
      }));
      moved.set(object.Key, versionOf(object));
    });

    await afterCopy();

    // Listed again, because another program may have added or replaced a photo
    // since. Those wait for the next pass.
    await deleteObjects(client, bucketName, (await list(from)).filter(isMoved));
    source = await list(from);
  }
};

// ── CDN ───────────────────────────────────────────────────────────────────────

// By wildcard, because a resumed action no longer knows what went before.
// Resolves to the error, if there is one.
const clearAlbums = async (clear, slugs) => {
  try {
    await clear(slugs.map(slug => `${slug}/*`));
    return undefined;
  } catch (error) {
    return error;
  }
};

// ── rename ────────────────────────────────────────────────────────────────────

const assertCanRename = async ({ client, bucketName, from, to, waiting }) => {
  if ([from, to].some(slug => slug.includes('/'))) {
    throw new Error('An album is one top-level folder, so its name cannot contain "/".');
  }
  if (from === to) throw new Error(`The album is already named "${to}".`);

  const keys = (await listAllObjects(client, bucketName)).map(({ Key }) => Key);
  const slugs = new Set(keys.filter(key => key.includes('/')).map(albumOf));
  // Without the album itself, so that a rename can change only the case.
  assertNewSlug(to, [...slugs].filter(slug => slug !== from));
  if (!slugs.has(from)) throw new Error(`There is no album named "${from}".`);

  // They would mix with this album's own, and one may be the only copy there is.
  if (waiting.some(isWaitingFor(to))) {
    throw new Error(`Originals are still waiting to upload to "${to}". Run \`npm run upload:originals\` first.`);
  }
};

// Copies everything before deleting anything, so that a rename cut off at any
// point leaves each photo under at least one name. Running it again finishes it.
// `cdnError` is set only when the CDN could not be cleared.
//
// `whenMoved` is for a caller that keeps references of its own to the album. It
// runs before the rename counts as finished, and again if that is resumed.
export const renameAlbum = ({ lock, originalsLock, ...options }) =>
  whileLocked({ lock, originalsLock }, () => renameLocked(options));

const renameLocked = async ({
  client,
  bucketName,
  from,
  to,
  queue = createPendingQueue(),
  stores = STORES,
  clear = invalidateCdn,
  recordPath = RECORD_PATH,
  whenMoved,
}) => {
  // First, so that a damaged queue stops this before anything changes.
  const waiting = queue.load();

  const unfinished = loadUnfinishedRename(recordPath);
  if (unfinished && (unfinished.from !== from || unfinished.to !== to)) throw unfinishedError(unfinished);

  if (!unfinished) {
    await assertCanRename({ client, bucketName, from, to, waiting });
    // No photo has the new name yet, so any details under it are left over from
    // deleted ones. Dropped before the record exists: from then on, what is
    // under the new name counts as newer.
    await dropMetadata(stores, to);
    saveRecord(recordPath, { from, to });
  }

  try {
    const metadata = createMetadataMove(stores, from, to);
    await moveObjects({
      client,
      bucketName,
      from,
      to,
      afterCopy: async () => {
        await metadata.carry();
        await rekeyQueue(queue, from, to);
      },
    });
    await rekeyQueue(queue, from, to);
    await metadata.finish();
    await whenMoved?.();

    // Not cleared after a failure: until this is published, the live list still
    // points at the old name, and the CDN's copies there are still right.
    const cdnError = await clearAlbums(clear, [from, to]);
    rmSync(recordPath, { force: true });
    return { cdnError };
  } catch (error) {
    throw new Error(`The rename of "${from}" to "${to}" stopped partway: ${error.message}`
      + '\nNo photo is lost. Do the same rename again to finish it.', { cause: error });
  }
};

// ── delete ────────────────────────────────────────────────────────────────────

// Whether anything is still kept under the album's name besides its objects, as
// after a delete that was cut off.
export const hasAlbumReferences = async ({ slug, queue = createPendingQueue(), stores = STORES }) => {
  if (queue.load().some(isWaitingFor(slug))) return true;
  const [favorites, ...maps] = await Promise.all(
    [stores.favorites, stores.covers, stores.lensOverrides, stores.exif].map(store => store.load()),
  );
  return [...favorites, ...maps.flatMap(Object.keys)].some(inAlbum(slug));
};

// `cdnError` is set only when the CDN could not be cleared. An error has
// `stoppedPartway` set if some of the album may be gone.
export const deleteAlbum = ({ lock, originalsLock, ...options }) =>
  whileLocked({ lock, originalsLock }, () => deleteLocked(options));

const deleteLocked = async ({
  client,
  bucketName,
  slug,
  queue = createPendingQueue(),
  stores = STORES,
  clear = invalidateCdn,
  recordPath = RECORD_PATH,
}) => {
  assertNotRenaming(slug, { recordPath });

  // Both read before anything changes, so that a damaged queue or an expired
  // sign-in stops this with the album whole.
  queue.load();
  const list = () => listAllObjects(client, bucketName, `${slug}/`);
  let objects = await list();

  // Resolves to whether there were any.
  const dropWaiting = async () => {
    let dropped = false;
    await queue.update((entries) => {
      const kept = entries.filter(entry => !isWaitingFor(slug)(entry));
      dropped = kept.length < entries.length;
      return dropped ? kept : entries;
    });
    return dropped;
  };

  try {
    let cdnError;
    // Cleared even after a partial failure, so that no deleted photo is left
    // being served.
    try {
      // Repeated until nothing is left, because another program may be adding
      // photos. The queue goes first: a waiting original would bring the album
      // back when it uploads.
      let dropped;
      let pass = 0;
      do {
        pass += 1;
        if (pass > MAX_PASSES) throw new Error(`Something keeps adding photos to "${slug}".`);
        dropped = await dropWaiting();
        await deleteObjects(client, bucketName, objects);
        objects = await list();
      } while (dropped || objects.length > 0);
    } finally {
      cdnError = await clearAlbums(clear, [slug]);
    }
    await dropMetadata(stores, slug);
    return { cdnError };
  } catch (error) {
    throw Object.assign(
      new Error(`Deleting "${slug}" stopped partway: ${error.message}\nDelete it again to finish.`, { cause: error }),
      { stoppedPartway: true },
    );
  }
};
