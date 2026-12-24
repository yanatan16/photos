import { linkSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { CopyObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { assertNewSlug } from './albumNames.js';
import { invalidateCdn } from './cdn.js';
import { mapWithConcurrency } from './concurrency.js';
import { copySource } from './keys.js';
import { listAllObjects } from './s3list.js';
import { createPendingQueue } from './pendingOriginals.js';
import { loadFavorites, updateFavorites } from './favoritesStore.js';
import { loadCovers, updateCovers } from './coversStore.js';
import { loadLensOverrides, updateLensOverrides } from './lensOverridesStore.js';
import { loadExifCache, updateExifCache } from './exifStore.js';

// Shared by the s3 command and the admin server, which runs for a long time:
// nothing here prints, exits, sets the exit code or publishes.

const CONCURRENCY = 8;

// Each pass picks up what another program added during the one before. This many
// means something keeps adding.
const MAX_PASSES = 10;

const RECORD_PATH = fileURLToPath(new URL('../.admin-rename.json', import.meta.url));

const STORES = {
  favorites: { load: loadFavorites, update: updateFavorites },
  covers: { load: loadCovers, update: updateCovers },
  lensOverrides: { load: loadLensOverrides, update: updateLensOverrides },
  exif: { load: loadExifCache, update: updateExifCache },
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

// Linked into place, which is all or nothing, and fails if another program has
// just started a rename.
const saveRecord = (path, record) => {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(record));
    linkSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
};

const unfinishedError = ({ from, to }) =>
  new Error(`The rename of "${from}" to "${to}" is unfinished. Finish it first, by doing that rename again.`);

// ── keys and metadata ─────────────────────────────────────────────────────────

// True for photo keys, and for the bare slug that covers are kept under. The
// slash keeps `fall` from matching `fall-2`.
const inAlbum = (slug) => (key) => key === slug || key.startsWith(`${slug}/`);

const renamer = (from, to) => (key) => to + key.slice(from.length);

const albumOf = (key) => key.split('/')[0];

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

    // A newer object under the new name is an earlier run's copy, or a photo
    // uploaded there since. Copying over that one would lose it.
    const target = new Map((await list(to)).map(object => [object.Key, object]));
    for (const object of source) {
      const existing = target.get(newKeyOf(object.Key));
      if (!moved.has(object.Key) && existing && existing.LastModified > object.LastModified) {
        moved.set(object.Key, versionOf(object));
      }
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
export const renameAlbum = async ({
  client,
  bucketName,
  from,
  to,
  queue = createPendingQueue(),
  stores = STORES,
  clear = invalidateCdn,
  recordPath = RECORD_PATH,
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

// `cdnError` is set only when the CDN could not be cleared.
export const deleteAlbum = async ({
  client,
  bucketName,
  slug,
  queue = createPendingQueue(),
  stores = STORES,
  clear = invalidateCdn,
  recordPath = RECORD_PATH,
}) => {
  // Its photos may be split between the two names, so deleting what looks like
  // a leftover copy could delete the only one.
  const unfinished = loadUnfinishedRename(recordPath);
  if (unfinished && [unfinished.from, unfinished.to].includes(slug)) throw unfinishedError(unfinished);

  // First, for two reasons: a damaged queue stops this before anything changes,
  // and a queued original would bring the album back when it uploads.
  await queue.update((entries) => {
    const kept = entries.filter(entry => !isWaitingFor(slug)(entry));
    return kept.length === entries.length ? entries : kept;
  });

  try {
    const objects = await listAllObjects(client, bucketName, `${slug}/`);
    let cdnError;
    // Cleared even after a partial failure, so that no deleted photo is left
    // being served.
    try {
      await deleteObjects(client, bucketName, objects);
    } finally {
      cdnError = await clearAlbums(clear, [slug]);
    }
    await dropMetadata(stores, slug);
    return { cdnError };
  } catch (error) {
    throw new Error(`Deleting "${slug}" stopped partway: ${error.message}\nDelete it again to finish.`, { cause: error });
  }
};
