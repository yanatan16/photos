import { randomUUID } from 'crypto';
import { albumSlugFromKey } from '../favorites.js';
import { listAlbumKeys } from '../s3list.js';
import { logicalPhotoKeys } from '../keys.js';
import { uploadOriginals } from '../uploadOriginals.js';
import { checkAndPublish, uploadPhotos } from '../uploadPhotos.js';
import { AdminError, isSignInError, toAdminError } from './errors.js';

// ── who is using which album ──────────────────────────────────────────────────

const overlap = (a, b) => [...a].some(value => b.has(value));

const conflicts = (a, b) => overlap(a.albums, b.albums) && (
  [a.kind, b.kind].includes('album')
  || (a.kind === 'job' && b.kind === 'delete')
  || (a.kind === 'delete' && b.kind === 'job')
  || overlap(a.keys, b.keys)
);

const BUSY = {
  album: 'This album is being renamed or deleted.',
  job: 'Photos in this album are being uploaded.',
};

// Notes what is under way, so that something it would clash with is refused:
//
// - `album`, a change to a whole album, clashes with anything in that album
// - `delete`, of one photo, clashes with a `job` in its album
// - anything clashes with another that names one of the same photo keys
//
// A job names the photos it is uploading, but one that uploads originals does
// not: a newer version of a photo may be added meanwhile.
export const createHolds = () => {
  const held = new Set();

  const hold = ({ kind, albums, keys = [] }) => {
    const wanted = { kind, albums: new Set(albums), keys: new Set(keys) };
    const other = [...held].find(existing => conflicts(existing, wanted));
    if (other) {
      throw new AdminError(`${BUSY[other.kind] ?? 'This photo is already being changed.'} Try again when that is done.`, {
        status: 409, code: 'busy',
      });
    }
    held.add(wanted);
    return () => { held.delete(wanted); };
  };

  return {
    hold,
    during: async (options, work) => {
      const release = hold(options);
      try {
        return await work();
      } finally {
        release();
      }
    },
    isWholeAlbumHeld: (album) => [...held].some(({ kind, albums }) => kind === 'album' && albums.has(album)),
  };
};

// ── jobs ──────────────────────────────────────────────────────────────────────

const MAX_JOBS = 20;

const viewOf = ({ loaded, ...job }) => ({
  ...job,
  done: job.items.filter(({ state }) => state === 'done').length,
  bytesDone: [...loaded.values()].reduce((total, bytes) => total + bytes, 0),
  items: job.items.map(item => ({ ...item })),
});

const createHooks = (job) => {
  const itemOf = ({ key }) => job.items.find(item => item.key === key);
  const fail = (item, error) => {
    job.loaded.delete(item.key);
    Object.assign(itemOf(item), { state: 'failed', note: null, error: toAdminError(error).message });
  };

  return {
    fail,
    onStart: (item) => { itemOf(item).state = 'running'; },
    onNote: (item, note) => { itemOf(item).note = note; },
    onProgress: (item, bytes) => { job.loaded.set(item.key, bytes); },
    onFinish: (item, { error } = {}) => {
      if (error) fail(item, error);
      else Object.assign(itemOf(item), { state: 'done', note: null });
    },
  };
};

// Jobs are only in memory: what they were uploading is on disk, and is offered
// again after a restart.
export const createJobs = () => {
  let jobs = [];

  const isFinished = ({ state }) => state !== 'running';

  // Makes room for a new job.
  const forget = ({ kind, album }) => {
    jobs = jobs.filter(job => !isFinished(job) || job.kind !== kind || job.album !== album);
    while (jobs.length >= MAX_JOBS && jobs.some(isFinished)) {
      const oldest = jobs.find(isFinished);
      jobs = jobs.filter(job => job !== oldest);
    }
  };

  // `work(hooks)` resolves to `{ error, message }`: `error` if the job failed.
  // One it throws has failed every photo that was not done.
  const run = async (job, work) => {
    const hooks = createHooks(job);
    let outcome;
    try {
      outcome = await work(hooks);
    } catch (error) {
      for (const item of job.items.filter(({ state }) => ['waiting', 'running'].includes(state))) hooks.fail(item, error);
      outcome = { error, message: toAdminError(error).message };
    }

    const { code, command } = outcome.error ? toAdminError(outcome.error) : {};
    Object.assign(job, {
      state: outcome.error ? 'failed' : 'done',
      message: outcome.message ?? null,
      ...(code && { code }),
      ...(command && { command }),
    });
  };

  // `items` are `{ id, key }`; the ID is that of a staged upload, if it has one.
  const start = ({ kind, album = null, items, work }) => {
    forget({ kind, album });
    const job = {
      id: randomUUID(),
      kind,
      album,
      state: 'running',
      total: items.length,
      items: items.map(({ id, key }) => ({ ...(id && { id }), key, state: 'waiting', note: null, error: null })),
      message: null,
      loaded: new Map(),
    };
    jobs.push(job);
    run(job, work);
    return job.id;
  };

  return {
    start,
    list: () => jobs.map(viewOf),
    // The staged uploads that running jobs are taking care of.
    runningIds: () => new Set(jobs.filter(job => !isFinished(job)).flatMap(job => job.items.map(({ id }) => id))),
  };
};

// ── the two kinds of upload ───────────────────────────────────────────────────

export const cdnWarning = ({ message }) =>
  `Old copies may be shown for a while, because the CDN could not be cleared: ${message}`;

const lines = (...parts) => parts.filter(Boolean).join('\n') || null;

const failuresIn = (results) => results.filter(({ error }) => error).map(({ error }) => error);

// The expired sign-in if there is one, as it is what has to be put right first.
const mainError = (errors) => errors.find(isSignInError) ?? errors.find(Boolean);

export const createUploads = ({ deps, holds, jobs, storesFor, assertNotRenaming, publishSoon }) => {
  const { createClient, bucketName, queue, staging, clear } = deps;
  // Trying again cannot help until the person has signed in.
  const retry = { ...deps.retry, shouldRetry: (error) => !isSignInError(error) };

  // The queue entries that an originals job is sending. A newer version of a
  // photo may take the place of one, whose copy is still being read.
  let sending = [];

  const sweep = () => {
    try {
      staging.sweep([...queue.load(), ...sending]);
    } catch {
      // Copies left behind only cost disk space. If this is because the queue or
      // the record is damaged, reading the state reports it.
    }
  };

  const discardWhere = (matches) => {
    const entries = queue.load();
    for (const { id } of staging.uploads().filter(matches)) staging.discard(id, entries);
    sweep();
  };

  // ── new photos ──────────────────────────────────────────────────────────────

  const sendPhotos = async ({ album, records, hooks }) => {
    const client = createClient();
    const present = logicalPhotoKeys([...await listAlbumKeys(client, bucketName, album)]);

    const { results, exifSaved, exifError, cdnError } = await uploadPhotos({
      client,
      bucketName,
      items: records.map(({ id, key, localPath }) => ({ id, key, filePath: localPath })),
      queue,
      replacedKeys: new Set(records.map(({ key }) => key).filter(key => present.has(key))),
      hooks,
      clear,
      updateExif: storesFor(client).exif.update,
      retry,
    });
    const failures = failuresIn(results);
    const uploaded = results.filter(({ error }) => !error).map(({ item }) => item);
    const warning = cdnError && cdnWarning(cdnError);

    // Only now, with the camera details saved too: until then, uploading the
    // photos again is what puts right anything that is missing.
    const finish = () => {
      for (const { id } of uploaded) staging.finish(id);
      if (uploaded.length > 0) staging.removeDraft(album);
    };

    if (!exifSaved) {
      return {
        error: mainError([...failures, exifError]),
        message: lines(`Not published: the camera details could not be saved: ${toAdminError(exifError).message}`
          + '\nUpload these photos again.', warning),
      };
    }

    if (failures.length > 0) {
      finish();
      const error = mainError(failures);
      return {
        error,
        message: lines(
          `Not published: ${failures.length} photo(s) failed. Try those again, or discard them and publish.`,
          isSignInError(error) && toAdminError(error).message,
          warning,
        ),
      };
    }

    const { published, reason, checkError } = await checkAndPublish({
      client, bucketName, album, failureCount: 0, exifSaved, publish: async () => publishSoon(),
    });
    if (checkError) {
      return {
        error: checkError,
        message: lines(`Not published: the album could not be checked: ${toAdminError(checkError).message}`
          + '\nUpload these photos again.', warning),
      };
    }

    finish();
    return published
      ? { message: warning ?? null }
      : { error: new Error(reason), message: lines(`Not published: ${reason}`, warning) };
  };

  const startPhotos = ({ album, ids }) => {
    // First, so that a damaged queue stops this before anything is sent.
    queue.load();
    const wanted = new Set(ids);
    const records = staging.uploads().filter(({ id }) => wanted.has(id));
    if (records.length < wanted.size) {
      throw new AdminError('Some of these photos are no longer waiting here. Reload the page.', { status: 404 });
    }
    if (records.some(({ key }) => albumSlugFromKey(key) !== album)) {
      throw new AdminError(`Some of these photos are not for "${album}".`, { status: 400 });
    }

    const release = holds.hold({ kind: 'job', albums: [album], keys: records.map(({ key }) => key) });
    try {
      assertNotRenaming(album);
    } catch (error) {
      release();
      throw error;
    }

    const jobId = jobs.start({
      kind: 'photos',
      album,
      items: records,
      work: async (hooks) => {
        try {
          return await sendPhotos({ album, records, hooks });
        } finally {
          release();
          sweep();
        }
      },
    });
    return { jobId };
  };

  // ── originals ───────────────────────────────────────────────────────────────

  const sendOriginals = async ({ entries, hooks }) => {
    let dropped = [];
    const { results, cdnError } = await uploadOriginals({
      client: createClient(),
      bucketName,
      queue,
      entries,
      hooks: {
        ...hooks,
        onPlan: (plan) => {
          dropped = plan.dropped;
          for (const entry of dropped) {
            hooks.fail(entry, new Error(`It is no longer at ${entry.localPath}, so it was taken off the list. Add the photo again.`));
          }
        },
      },
      clear,
      isStaged: staging.isStaged,
      removeStaged: staging.removeStaged,
      retry,
    });
    const failures = failuresIn(results);
    const error = mainError(failures);

    return {
      error: error ?? (dropped.length > 0 ? new Error('files are missing') : undefined),
      message: lines(
        failures.length > 0 && `${failures.length} original(s) failed. They are still waiting, so upload them again.`,
        isSignInError(error) && toAdminError(error).message,
        dropped.length > 0 && `${dropped.length} original(s) could not be found.`,
        cdnError && cdnWarning(cdnError),
      ),
    };
  };

  const lockOriginals = async () => {
    const busy = (cause) => new AdminError('Originals are already being uploaded, here or in a terminal.', {
      status: 409, code: 'busy', cause,
    });
    try {
      return await deps.lockOriginals();
    } catch (error) {
      throw error.code === 'ELOCKED' ? busy(error) : error;
    }
  };

  const startOriginals = async () => {
    const unlock = await lockOriginals();
    try {
      const entries = queue.load();
      if (entries.length === 0) throw new AdminError('No originals are waiting.', { status: 400 });

      const release = holds.hold({ kind: 'job', albums: entries.map(({ key }) => albumSlugFromKey(key)) });
      sending = entries;
      const jobId = jobs.start({
        kind: 'originals',
        items: entries.map(({ key }) => ({ key })),
        work: async (hooks) => {
          try {
            return await sendOriginals({ entries, hooks });
          } finally {
            sending = [];
            release();
            unlock();
            sweep();
          }
        },
      });
      return { jobId };
    } catch (error) {
      unlock();
      throw error;
    }
  };

  return { startPhotos, startOriginals, discardWhere, sweep };
};
