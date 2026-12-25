import { statSync } from 'fs';
import { fileURLToPath } from 'url';
import { createS3Client, getBucketName, getPublicUrl } from '../s3client.js';
import { logicalPhotoKeys } from '../keys.js';
import { displayName, slugFromName } from '../albumNames.js';
import {
  RECORD_PATH, deleteAlbum as deleteStoredAlbum, hasAlbumReferences, loadUnfinishedRename, lockAlbumActions,
  renameAlbum as renameStoredAlbum,
} from '../albumActions.js';
import { buildAlbumList } from '../albumList.js';
import { invalidateCdn } from '../cdn.js';
import { deletePhoto as deleteStoredPhoto } from '../deletePhoto.js';
import { albumSlugFromKey, favoriteKey, filenameFromKey } from '../favorites.js';
import { createFileLock } from '../fileLock.js';
import { createJsonStore, lockEdits } from '../jsonStore.js';
import { FAVORITES_KEY } from '../favoritesStore.js';
import { COVERS_KEY } from '../coversStore.js';
import { LENS_OVERRIDES_KEY } from '../lensOverridesStore.js';
import { EXIF_CACHE_KEY } from '../exifStore.js';
import { createPendingQueue, pendingEntriesUnder } from '../pendingOriginals.js';
import { loadAlbumData, publishList } from '../publishList.js';
import { listAlbumKeys, listAllObjects } from '../s3list.js';
import { lockOriginals } from '../uploadOriginals.js';
import { assertFilename, assertIds, assertName, assertPhotoKey, assertSlug, newSlug, refuse } from './checks.js';
import { AdminError, toAdminError } from './errors.js';
import { createHolds, shareLock } from './holds.js';
import { cdnWarning, createJobs, createUploads } from './jobs.js';
import { createStaging } from './staging.js';

// Everything the admin can do, with no HTTP. It runs for as long as the admin is
// open, beside commands that may change the same things.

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

// ── publishing ────────────────────────────────────────────────────────────────

const WAITING = 'Waiting for photos to finish uploading.';

// Publishing takes seconds, so nothing waits for it: how it went is in the state.
// Only the latest one is reported, as it includes every change before.
const createBackgroundPublisher = (publish) => {
  let current = { state: 'idle', message: null };
  let latest = 0;
  let pauses = 0;
  let isWaiting = false;

  const report = (state) => {
    latest += 1;
    const own = latest;
    current = state;
    return (outcome) => { if (own === latest) current = outcome; };
  };

  const start = () => {
    const settle = report({ state: 'running', message: null });
    (async () => publish())().then(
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

  return {
    state: () => current,
    isWaiting: () => isWaiting,
    soon: () => {
      if (pauses === 0) {
        start();
        return;
      }
      isWaiting = true;
      report({ state: 'running', message: WAITING });
    },
    // Until the function this returns is called, publishes wait. One then does for
    // all of them.
    pause: () => {
      pauses += 1;
      return () => {
        pauses -= 1;
        if (pauses > 0 || !isWaiting) return;
        isWaiting = false;
        start();
      };
    },
  };
};

// ── service ───────────────────────────────────────────────────────────────────

// All required, so that a test which forgets one fails, rather than reaching the
// live site or this project's own files.
const REQUIRED = [
  'createClient', 'bucketName', 'publicUrl', 'queue', 'staging', 'recordPath',
  'lockAdmin', 'lockAlbums', 'lockEdits', 'lockOriginals', 'clear', 'publish',
];

// `retry` takes withRetry's options, for the uploads. Nothing happens, on disk or
// anywhere else, until start().
export const createService = (deps) => {
  const missing = REQUIRED.filter(name => deps?.[name] === undefined);
  if (missing.length > 0) throw new Error(`createService needs ${missing.join(', ')}.`);

  const { createClient, bucketName, publicUrl, queue, staging, recordPath, clear } = deps;
  const holds = createHolds();
  const jobs = createJobs();
  const publishing = createBackgroundPublisher(deps.publish);
  const lockOriginals = shareLock(deps.lockOriginals);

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

  // For originals, whichever albums they are for: one sent to either name of an
  // album that is half renamed could make the rename impossible to finish.
  const assertNoRename = () => {
    const unfinished = loadUnfinishedRename(recordPath);
    if (!unfinished) return;
    const { from, to } = unfinished;
    if (holds.isWholeAlbumHeld(to)) {
      refuse(409, `"${from}" is being renamed to "${to}". Upload the originals when that is done.`, 'busy');
    }
    refuse(409, `The rename of "${from}" to "${to}" is unfinished. Finish it first, then upload the originals.`, 'renaming');
  };

  const uploads = createUploads({
    deps, holds, jobs, storesFor, assertNotRenaming, assertNoRename, publishing, lockOriginals,
  });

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
      publish: publishing.state(),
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
      originalsLock: lockOriginals,
      whenMoved: () => staging.renameAlbum(from, to),
    });
    publishing.soon();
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

  // Tried once more if it stops partway: once its files are gone the album is no
  // longer listed, so there would be nothing left to click to finish it.
  const deleteStored = async (run) => {
    try {
      return await run();
    } catch (error) {
      if (!error.stoppedPartway) throw error;
      // The second try may be refused before it does anything, and then says nothing
      // about what the first one left.
      return run().catch((secondError) => { throw secondError.stoppedPartway ? secondError : error; });
    }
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
        try {
          ({ cdnError } = await deleteStored(() => deleteStoredAlbum({
            client,
            bucketName,
            slug,
            queue,
            stores,
            clear,
            recordPath,
            lock: deps.lockAlbums,
            originalsLock: lockOriginals,
          })));
        } catch (error) {
          if (!error.stoppedPartway) throw error;
          // Some of its photos may be gone, which the live list must not still show.
          publishing.soon();
          const { message, status: httpStatus, code, command } = toAdminError(error);
          throw new AdminError(message, {
            // The page offers to finish it, even once the album is not listed.
            status: httpStatus, code: code === 'sign-in' ? code : 'unfinished', command, cause: error,
          });
        }
        publishing.soon();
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
      publishing.soon();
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

  // An upload of originals in a terminal has read its queue already, so it would
  // send a photo deleted meanwhile again. One in this process shares the lock, and
  // `holds` keeps it apart.
  const whileNoOriginalsUpload = async (work) => {
    const release = await lockOriginals().catch((error) => {
      throw error.code === 'ELOCKED'
        ? new AdminError('Originals are being uploaded, or an album is being renamed or deleted, in a terminal. '
          + `Try again when that is done.\n${error.message}`, { status: 409, code: 'busy', cause: error })
        : error;
    });
    try {
      return await work();
    } finally {
      release();
    }
  };

  const deletePhoto = async (key) => {
    assertPhotoKey(key);
    const album = albumSlugFromKey(key);
    return holds.during({ kind: 'delete', albums: [album], keys: [key] }, () => whileNoOriginalsUpload(async () => {
      assertNotRenaming(album);
      let cdnError;
      const run = () => deleteStoredPhoto(key, {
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

      // Once its files are gone the photo is no longer listed, so there would be
      // nothing left to click to finish the cleanup.
      let cleanupError;
      await run().catch((error) => {
        if (!error.filesDeleted) throw error;
        return run().catch((secondError) => { cleanupError = secondError; });
      });

      publishing.soon();
      let discardError;
      try {
        uploads.discardWhere(upload => upload.key === key);
      } catch (error) {
        discardError = error;
      }

      const problems = [
        cleanupError && {
          text: 'not everything recorded about it could be removed',
          error: toAdminError(cleanupError.filesDeleted ? cleanupError.cause : cleanupError),
        },
        discardError && { text: 'a copy waiting on this Mac could not be discarded', error: toAdminError(discardError) },
      ].filter(Boolean);
      if (problems.length > 0) {
        const { status: httpStatus, code, command } = problems[0].error;
        const reasons = problems.map(({ text, error }) => `${text}: ${error.message}`).join('\nAlso, ');
        throw new AdminError(`"${filenameFromKey(key)}" is deleted, but ${reasons}`, {
          status: httpStatus, code, command, cause: cleanupError ?? discardError,
        });
      }
      return warningFrom(cdnError);
    }));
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
    publishing.soon();
    return {};
  };

  // Whether ending the program now could leave the live list without a change that
  // was made. Reads nothing from disk, so nothing can keep it from answering.
  const mayBeUnpublished = async () => publishing.state().state !== 'idle' || holds.isAnyWholeAlbumHeld();

  const methods = {
    state, status, mayBeUnpublished, previewName, createAlbum, renameAlbum, finishRename, deleteAlbum,
    stagePhoto, startUpload, startOriginals: uploads.startOriginals, discardUploads,
    setFavorite, setCover, deletePhoto, publish,
  };

  // ── opening and closing ─────────────────────────────────────────────────────

  let closeAdmin = null;

  // Call before anything else. Two admins would each remove copies that the other
  // is still writing, so there is only ever one.
  const start = async () => {
    const release = await deps.lockAdmin().catch((error) => {
      throw error.code === 'ELOCKED'
        ? new AdminError(`The admin is already open.\n${error.message}`, { status: 409, code: 'already-open', cause: error })
        : error;
    });
    closeAdmin = release;
    // Copies left by an admin that crashed.
    uploads.sweep();
  };

  // For when the program is about to end: it does not wait for jobs. Photos that
  // were still uploading are offered again next time.
  const stop = async () => {
    closeAdmin?.();
    closeAdmin = null;
  };

  const whenOpen = (method) => async (...args) => {
    if (!closeAdmin) throw new AdminError('The admin has not been started.');
    return method(...args);
  };

  // Every failure leaves here as an AdminError.
  const reporting = (method) => async (...args) => {
    try {
      return await method(...args);
    } catch (error) {
      throw toAdminError(error);
    }
  };

  const open = Object.entries(methods).map(([name, method]) => [name, reporting(whenOpen(method))]);
  return { start: reporting(start), stop: reporting(stop), ...Object.fromEntries(open) };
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
  lockAdmin: createFileLock({ path: inProject('.admin.lock'), timeoutMs: 0 }),
  lockAlbums: lockAlbumActions,
  lockEdits,
  lockOriginals,
  clear: (keys) => invalidateCdn(keys),
  publish: publishList,
});
