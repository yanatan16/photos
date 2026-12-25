import { statSync } from 'fs';
import { extname } from 'path';
import { fileURLToPath } from 'url';
import { createS3Client, getBucketName, getPublicUrl } from '../s3client.js';
import { assertAlbumSlug, logicalPhotoKeys } from '../keys.js';
import { assertNewSlug, displayName, slugFromName } from '../albumNames.js';
import {
  RECORD_PATH, deleteAlbum as deleteStoredAlbum, hasAlbumReferences, loadUnfinishedRename, lockAlbumActions,
  renameAlbum as renameStoredAlbum,
} from '../albumActions.js';
import { buildAlbumList } from '../albumList.js';
import { invalidateCdn } from '../cdn.js';
import { deletePhoto as deleteStoredPhoto } from '../deletePhoto.js';
import { albumSlugFromKey, favoriteKey, filenameFromKey } from '../favorites.js';
import { createJsonStore, lockEdits } from '../jsonStore.js';
import { FAVORITES_KEY } from '../favoritesStore.js';
import { COVERS_KEY } from '../coversStore.js';
import { LENS_OVERRIDES_KEY } from '../lensOverridesStore.js';
import { EXIF_CACHE_KEY } from '../exifStore.js';
import { createPendingQueue, pendingEntriesUnder } from '../pendingOriginals.js';
import { loadAlbumData, publishList } from '../publishList.js';
import { listAlbumKeys, listAllObjects } from '../s3list.js';
import { SUPPORTED_EXTENSIONS } from '../upload.js';
import { lockOriginals } from '../uploadOriginals.js';
import { AdminError, toAdminError } from './errors.js';
import { cdnWarning, createHolds, createJobs, createUploads } from './jobs.js';
import { createStaging } from './staging.js';

// Everything the admin can do, with no HTTP. It runs for as long as the admin is
// open, beside commands that may change the same things.

// ── checks on what the page sends ─────────────────────────────────────────────

const refuse = (status, message, code) => { throw new AdminError(message, { status, code }); };

const HEIC = new Set(['.heic', '.heif']);

// The longest name a Mac's disk allows.
const MAX_NAME_BYTES = 255;

const assertFilename = (filename) => {
  if (typeof filename !== 'string' || !filename) refuse(400, 'The file has no name.');
  if (filename.includes('/') || filename.startsWith('.') || /\p{Cc}/u.test(filename)) {
    refuse(400, `"${filename}" cannot be used as a file name: it has a slash, a leading dot or a control character.`);
  }
  if (Buffer.byteLength(filename) > MAX_NAME_BYTES) refuse(400, `The file name "${filename}" is too long.`);

  const extension = extname(filename).toLowerCase();
  if (SUPPORTED_EXTENSIONS.has(extension)) return;
  refuse(415, HEIC.has(extension)
    ? `"${filename}" is a HEIC photo, which cannot be resized here. Export it as a JPEG first.`
    : `"${filename}" is not a supported photo. Use a JPEG, PNG, GIF, WebP or AVIF file.`);
};

const assertSlug = (slug) => {
  if (typeof slug !== 'string' || !slug || slug.includes('/') || slug.startsWith('.')) refuse(400, 'That is not an album.');
};

// Refuses the bucket's root files above all: they hold every album's details.
const assertPhotoKey = (key) => {
  if (typeof key !== 'string' || key.startsWith('.') || !logicalPhotoKeys([key]).has(key)) {
    refuse(400, 'That is not a photo.');
  }
  try {
    assertAlbumSlug(key);
  } catch (error) {
    refuse(400, error.message);
  }
};

const assertIds = (ids) => {
  if (!Array.isArray(ids) || ids.length === 0) refuse(400, 'No photos were named.');
};

const assertName = (name) => {
  if (typeof name !== 'string') refuse(400, 'The album has no name.');
};

const newSlug = (name, taken) => {
  const slug = slugFromName(name);
  const check = (existing, status, code) => {
    try {
      assertNewSlug(slug, existing);
    } catch (error) {
      refuse(status, error.message, code);
    }
  };
  check([], 400);
  check(taken, 409, 'exists');
  return slug;
};

// ── small helpers ─────────────────────────────────────────────────────────────

const sizeOf = (path) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

const warningFrom = (cdnError) => (cdnError ? { warning: cdnWarning(cdnError) } : {});

const albumsOf = (keys) => new Set(keys.filter(key => key.includes('/')).map(albumSlugFromKey));

// ── service ───────────────────────────────────────────────────────────────────

// All required, so that a test which forgets one fails, rather than reaching the
// live site or this project's own files.
const REQUIRED = [
  'createClient', 'bucketName', 'publicUrl', 'queue', 'staging', 'recordPath',
  'lockAlbums', 'lockEdits', 'lockOriginals', 'clear', 'publish',
];

// `retry` takes withRetry's options, for the uploads.
export const createService = (deps) => {
  const missing = REQUIRED.filter(name => deps?.[name] === undefined);
  if (missing.length > 0) throw new Error(`createService needs ${missing.join(', ')}.`);

  const { createClient, bucketName, publicUrl, queue, staging, recordPath, clear } = deps;
  const holds = createHolds();
  const jobs = createJobs();

  const storesFor = (client) => {
    const store = (key, fallback) => createJsonStore(key, fallback, { client, bucketName, lock: deps.lockEdits });
    return {
      favorites: store(FAVORITES_KEY, []),
      covers: store(COVERS_KEY, {}),
      lensOverrides: store(LENS_OVERRIDES_KEY, {}),
      exif: store(EXIF_CACHE_KEY, {}),
    };
  };

  const assertNotRenaming = (...albums) => {
    const unfinished = loadUnfinishedRename(recordPath);
    if (unfinished && [unfinished.from, unfinished.to].some(slug => albums.includes(slug))) {
      refuse(409, `The rename of "${unfinished.from}" to "${unfinished.to}" is unfinished. Finish it first.`, 'renaming');
    }
  };

  // ── publishing ──────────────────────────────────────────────────────────────

  let publishState = { state: 'idle', message: null };
  let publishes = 0;

  // Publishing takes seconds, so nothing waits for it: how it went is in the
  // state. Only the latest one is reported, as it includes every change before.
  const publishSoon = () => {
    publishes += 1;
    const own = publishes;
    const settle = (state) => { if (own === publishes) publishState = state; };
    publishState = { state: 'running', message: null };

    (async () => deps.publish())().then(
      () => settle({ state: 'idle', message: null }),
      (error) => {
        const { message, code, command } = toAdminError(error);
        settle({
          state: 'failed',
          message: `Your changes are saved, but they are not live yet: ${message}`,
          ...(code && { code }),
          ...(command && { command }),
        });
      },
    );
  };

  const uploads = createUploads({ deps, holds, jobs, storesFor, assertNotRenaming, publishSoon });

  // ── state ───────────────────────────────────────────────────────────────────

  const status = async () => {
    const waiting = queue.load();
    const running = jobs.runningIds();
    const unfinished = loadUnfinishedRename(recordPath);

    return {
      originals: {
        count: waiting.length,
        bytes: waiting.reduce((total, { localPath }) => total + sizeOf(localPath), 0),
      },
      stagedBytes: staging.bytes(),
      interrupted: staging.uploads().filter(({ id }) => !running.has(id)).map(({ id, key }) => ({ id, key })),
      jobs: jobs.list(),
      publish: publishState,
      // One that is under way here needs no finishing.
      unfinishedRename: unfinished && !holds.isWholeAlbumHeld(unfinished.to) ? unfinished : null,
    };
  };

  const stagedAlbums = () => new Set([...staging.drafts(), ...albumsOf(staging.uploads().map(({ key }) => key))]);

  // From the bucket rather than the published list, so that photos which are not
  // live yet show too.
  const loadAlbums = async () => {
    const { objects, ...details } = await loadAlbumData({ client: createClient(), bucketName });
    const { albums } = buildAlbumList(objects, publicUrl, details);
    const present = new Set(objects.map(({ Key }) => Key));
    const favorites = new Set(details.favoriteKeys);
    const queued = queue.load();
    const queuedKeys = new Set(queued.map(({ key }) => key));

    const describe = ({ id, name, year, cover = null, photos: found = [] }) => {
      const photos = found.map((photo) => {
        const key = favoriteKey(id, photo.filename);
        return {
          ...photo,
          key,
          favorite: favorites.has(key),
          isCover: photo.thumbnail === cover,
          waiting: queuedKeys.has(key),
          hasOriginal: present.has(key),
        };
      });
      return {
        id,
        name,
        year,
        cover,
        count: photos.length,
        draft: photos.length === 0,
        waiting: pendingEntriesUnder(queued, id).length,
        missingOriginals: photos.filter(photo => !photo.hasOriginal && !photo.waiting).length,
        photos,
      };
    };

    const stored = new Set(albums.map(({ id }) => id));
    const drafts = [...stagedAlbums()].filter(slug => !stored.has(slug));
    return [...drafts.map(slug => ({ id: slug, ...displayName(slug) })), ...albums].map(describe);
  };

  const state = async () => {
    const albums = await loadAlbums();
    return { albums, ...(await status()) };
  };

  // ── albums ──────────────────────────────────────────────────────────────────

  const loadStoredAlbums = async (client) =>
    albumsOf((await listAllObjects(client, bucketName)).map(({ Key }) => Key));

  const takenSlugs = (stored) =>
    new Set([...stored, ...stagedAlbums(), ...albumsOf(queue.load().map(({ key }) => key))]);

  const previewName = async (name) => {
    assertName(name);
    const slug = slugFromName(name);
    return { slug, ...displayName(slug) };
  };

  const createAlbum = async (name) => {
    assertName(name);
    const requested = newSlug(name, []);
    return holds.during({ kind: 'album', albums: [requested] }, async () => {
      assertNotRenaming(requested);
      const slug = newSlug(name, takenSlugs(await loadStoredAlbums(createClient())));
      staging.addDraft(slug);
      return { slug };
    });
  };

  const moveAlbum = async (client, from, to) => {
    const { cdnError } = await renameStoredAlbum({
      client,
      bucketName,
      from,
      to,
      queue,
      stores: storesFor(client),
      clear,
      recordPath,
      lock: deps.lockAlbums,
      whenMoved: () => staging.renameAlbum(from, to),
    });
    publishSoon();
    return { slug: to, ...warningFrom(cdnError) };
  };

  const renameAlbum = async ({ from, name }) => {
    assertSlug(from);
    assertName(name);
    const to = newSlug(name, []);
    if (to === from) refuse(400, `The album is already named "${to}".`);

    return holds.during({ kind: 'album', albums: [from, to] }, async () => {
      // Any of them, not just one of this album: only one rename can be unfinished.
      const unfinished = loadUnfinishedRename(recordPath);
      if (unfinished) assertNotRenaming(unfinished.from);

      const client = createClient();
      const stored = await loadStoredAlbums(client);
      if (!stored.has(from) && !stagedAlbums().has(from)) refuse(404, `There is no album named "${from}".`);
      // Without the album itself, so that a rename can change only the case.
      newSlug(name, [...takenSlugs(stored)].filter(slug => slug !== from));

      if (stored.has(from)) return moveAlbum(client, from, to);
      staging.renameAlbum(from, to);
      return { slug: to };
    });
  };

  const finishRename = async () => {
    const unfinished = loadUnfinishedRename(recordPath);
    if (!unfinished) refuse(404, 'No rename is unfinished.');
    const { from, to } = unfinished;
    return holds.during({ kind: 'album', albums: [from, to] }, () => moveAlbum(createClient(), from, to));
  };

  const deleteAlbum = async (slug) => {
    assertSlug(slug);
    return holds.during({ kind: 'album', albums: [slug] }, async () => {
      assertNotRenaming(slug);
      const client = createClient();
      const stores = storesFor(client);

      const isStored = (await listAlbumKeys(client, bucketName, slug)).size > 0
        // One whose delete was cut off may have only its details left.
        || await hasAlbumReferences({ slug, queue, stores });
      if (!isStored && !stagedAlbums().has(slug)) refuse(404, `There is no album named "${slug}".`);

      let cdnError;
      if (isStored) {
        ({ cdnError } = await deleteStoredAlbum({
          client, bucketName, slug, queue, stores, clear, recordPath, lock: deps.lockAlbums,
        }));
        publishSoon();
      }

      uploads.discardWhere(({ key }) => albumSlugFromKey(key) === slug);
      staging.removeDraft(slug);
      return warningFrom(cdnError);
    });
  };

  // ── photos ──────────────────────────────────────────────────────────────────

  const stagePhoto = async ({ album, filename, replace = false, stream }) => {
    // The upload may be cancelled before the copying starts, and an error that
    // nothing listens for would end the program.
    stream.on('error', () => {});
    assertSlug(album);
    assertFilename(filename);
    const key = favoriteKey(album, filename);

    return holds.during({ kind: 'stage', albums: [album], keys: [key] }, async () => {
      assertNotRenaming(album);
      const present = await listAlbumKeys(createClient(), bucketName, album);
      // Before the copying, so that a damaged queue stops this.
      const queued = queue.load();
      if (present.size === 0 && !stagedAlbums().has(album)) refuse(404, `There is no album named "${album}".`);

      const exists = logicalPhotoKeys([...present]).has(key)
        || [...queued, ...staging.uploads()].some(entry => entry.key === key);
      if (exists && !replace) refuse(409, `"${filename}" is already in this album.`, 'exists');

      const { id } = await staging.stage({ key, stream });
      // An older copy of this photo may no longer be needed.
      if (exists) uploads.sweep();
      return { id };
    });
  };

  // Something small that is saved in one of the JSON files, then published.
  const edit = (key, change) => {
    assertPhotoKey(key);
    const album = albumSlugFromKey(key);
    return holds.during({ kind: 'edit', albums: [album] }, async () => {
      assertNotRenaming(album);
      await change(storesFor(createClient()));
      publishSoon();
    });
  };

  const setFavorite = async ({ key, favorite }) => {
    if (typeof favorite !== 'boolean') refuse(400, 'Say whether the photo is a favorite.');
    await edit(key, ({ favorites }) => favorites.update((list) => {
      if (list.includes(key) === favorite) return list;
      return favorite ? [...list, key] : list.filter(other => other !== key);
    }));
    return { key, favorite };
  };

  const setCover = async (key) => {
    await edit(key, ({ covers }) => covers.update(current => ({
      ...current, [albumSlugFromKey(key)]: filenameFromKey(key),
    })));
    return { key };
  };

  const deletePhoto = async (key) => {
    assertPhotoKey(key);
    const album = albumSlugFromKey(key);
    return holds.during({ kind: 'delete', albums: [album], keys: [key] }, async () => {
      assertNotRenaming(album);
      let cdnError;
      await deleteStoredPhoto(key, {
        client: createClient(),
        bucketName,
        queue,
        recordPath,
        lock: deps.lockEdits,
        clear: async (keys) => {
          try {
            await clear(keys);
          } catch (error) {
            cdnError = error;
          }
        },
      });
      publishSoon();
      uploads.discardWhere(upload => upload.key === key);
      return warningFrom(cdnError);
    });
  };

  const discardUploads = async (ids) => {
    assertIds(ids);
    const keys = staging.uploads().filter(({ id }) => ids.includes(id)).map(({ key }) => key);
    return holds.during({ kind: 'edit', albums: albumsOf(keys), keys }, async () => {
      uploads.discardWhere(({ id }) => ids.includes(id));
      return {};
    });
  };

  const startUpload = async ({ album, ids }) => {
    assertSlug(album);
    assertIds(ids);
    return uploads.startPhotos({ album, ids });
  };

  const publish = async () => {
    publishSoon();
    return {};
  };

  // ── start-up ────────────────────────────────────────────────────────────────

  // Copies left by an admin that was closed or crashed.
  uploads.sweep();

  const methods = {
    state, status, previewName, createAlbum, renameAlbum, finishRename, deleteAlbum,
    stagePhoto, startUpload, startOriginals: uploads.startOriginals, discardUploads,
    setFavorite, setCover, deletePhoto, publish,
  };

  // Every failure leaves here as an AdminError.
  return Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, async (...args) => {
    try {
      return await method(...args);
    } catch (error) {
      throw toAdminError(error);
    }
  }]));
};

// ── the real thing ────────────────────────────────────────────────────────────

const inProject = (name) => fileURLToPath(new URL(`../../${name}`, import.meta.url));

// For start-up only: everything here changes the live site.
export const liveDependencies = () => ({
  createClient: createS3Client,
  bucketName: getBucketName(),
  publicUrl: getPublicUrl(),
  queue: createPendingQueue(),
  staging: createStaging({ dir: inProject('.staged-originals'), statePath: inProject('.admin-state.json') }),
  recordPath: RECORD_PATH,
  lockAlbums: lockAlbumActions,
  lockEdits,
  lockOriginals,
  clear: (keys) => invalidateCdn(keys),
  publish: publishList,
});
