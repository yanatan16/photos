import { randomUUID } from 'crypto';
import { albumSlugFromKey } from '../favorites.js';
import { count } from '../format.js';
import { listAlbumKeys } from '../s3list.js';
import { logicalPhotoKeys } from '../keys.js';
import { uploadOriginals } from '../uploadOriginals.js';
import { checkAndPublish, uploadPhotos } from '../uploadPhotos.js';
import { AdminError, isSignInError, toAdminError } from './errors.js';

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
    failUnfinished: (error) => {
      for (const item of job.items.filter(({ state }) => ['waiting', 'running'].includes(state))) fail(item, error);
    },
    onStart: (item) => { itemOf(item).state = 'running'; },
    onNote: (item, note) => { itemOf(item).note = note; },
    onProgress: (item, bytes) => { job.loaded.set(item.key, bytes); },
    onFinish: (item, { error, note = null } = {}) => {
      if (error) fail(item, error);
      else Object.assign(itemOf(item), { state: 'done', note });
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
      hooks.failUnfinished(error);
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

// `lockOriginals` may be held by a whole-album action in this process too, whose
// albums are kept apart from the job's by `holds`.
export const createUploads = ({
  deps, holds, jobs, storesFor, assertNotRenaming, assertNoRename, publishing, lockOriginals,
}) => {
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
      // The queue or the record is damaged, which reading the state reports. Until
      // it is repaired, nothing says which copies are still needed.
    }
  };

  const discardWhere = (matches) => {
    const entries = queue.load();
    for (const { id } of staging.uploads().filter(matches)) staging.discard(id, entries);
    sweep();
  };

  // ── new photos ──────────────────────────────────────────────────────────────

  // The batches whose photos are not all in S3 yet, with their camera details.
  const uploading = new Set();
  // Album → the batch that began last.
  const newest = new Map();
  const isAlbumUploading = (album) => [...uploading].some(batch => batch.album === album);

  // Only the last batch to finish in an album checks and publishes it. To an
  // earlier one, photos that another is still sending would look incomplete.
  const sendPhotos = async ({ batch, hooks }) => {
    const { album, records } = batch;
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
    uploading.delete(batch);

    const failures = failuresIn(results);
    const uploaded = results.filter(({ error }) => !error).map(({ item }) => item);
    const warning = cdnError && cdnWarning(cdnError);

    // Only now, with the camera details saved too: until then, uploading the
    // photos again is what puts right anything that is missing.
    const finish = () => {
      for (const { id } of uploaded) staging.finish(id);
      if (uploaded.length > 0) staging.removeDraft(album);
    };
    const failed = (error, reason) => ({ error, message: lines(heldBack(album, reason), warning) });
    const succeeded = () => {
      finish();
      return { message: warning ?? null };
    };

    if (!exifSaved) {
      return failed(
        mainError([...failures, exifError]),
        `The camera details could not be saved: ${toAdminError(exifError).message}\nUpload these photos again.`,
      );
    }

    if (failures.length > 0) {
      finish();
      const error = mainError(failures);
      return failed(error, lines(
        `${count(failures.length, 'photo')} failed. ${failures.length === 1
          ? 'Try it again, or discard it and publish.'
          : 'Try those again, or discard them and publish.'}`,
        isSignInError(error) && toAdminError(error).message,
      ));
    }

    if (isAlbumUploading(album)) return succeeded();
    const newestAtCheck = newest.get(album);
    const { published, checkError, missing } = await checkAndPublish({
      client, bucketName, album, failureCount: 0, exifSaved, publish: async () => publishing.soon(),
    });
    // A batch that began during the check may have been seen half done. It makes a
    // check of its own.
    if (published || newest.get(album) !== newestAtCheck) return succeeded();
    if (checkError) {
      return failed(
        checkError,
        `The album could not be checked: ${toAdminError(checkError).message}\nUpload these photos again.`,
      );
    }
    finish();
    // As the upload command says it, but in proper singular or plural.
    const reason = `${count(missing, 'photo')} in this album ${missing === 1 ? 'lacks' : 'lack'} camera details, `
      + 'so it would be published with upload-time dates.\nRun `npm run process`, which saves them and then publishes.';
    return failed(new Error(reason), reason);
  };

  // The album may still be published, by another batch or with an edit that is
  // waiting for this one to end.
  const heldBack = (album, reason) =>
    (isAlbumUploading(album) || publishing.isWaiting() ? reason : `Not published. ${reason}`);

  const runPhotos = async ({ batch, hooks }) => {
    try {
      return await sendPhotos({ batch, hooks });
    } catch (error) {
      uploading.delete(batch);
      hooks.failUnfinished(error);
      return { error, message: heldBack(batch.album, toAdminError(error).message) };
    }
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

    const batch = { album, records };
    uploading.add(batch);
    newest.set(album, batch);
    // An album being uploaded would be published incomplete, whatever the change
    // that asked for it.
    const resumePublishing = publishing.pause();

    const jobId = jobs.start({
      kind: 'photos',
      album,
      items: records,
      work: async (hooks) => {
        try {
          return await runPhotos({ batch, hooks });
        } finally {
          release();
          sweep();
          resumePublishing();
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
        failures.length > 0 && `${count(failures.length, 'original')} failed. ${failures.length === 1
          ? 'It is still waiting, so upload it again.'
          : 'They are still waiting, so upload them again.'}`,
        isSignInError(error) && toAdminError(error).message,
        dropped.length > 0 && `${count(dropped.length, 'original')} could not be found.`,
        cdnError && cdnWarning(cdnError),
      ),
    };
  };

  const busy = (cause) => new AdminError('Originals are already being uploaded, here or in a terminal.', {
    status: 409, code: 'busy', cause,
  });

  let isSending = false;

  const startOriginals = async () => {
    // The lock alone does not keep a second job out, as it is shared here.
    if (isSending) throw busy();
    isSending = true;

    const ends = [() => { isSending = false; }];
    const end = () => { for (const step of ends.reverse()) step(); };
    try {
      ends.push(await lockOriginals().catch((error) => { throw error.code === 'ELOCKED' ? busy(error) : error; }));

      // From here to the hold nothing waits, so no rename of these albums can begin
      // in between: one in a terminal needs the lock, and one here needs the hold.
      assertNoRename();
      const entries = queue.load();
      if (entries.length === 0) throw new AdminError('No originals are waiting.', { status: 400 });

      ends.push(holds.hold({ kind: 'job', albums: entries.map(({ key }) => albumSlugFromKey(key)) }));
      sending = entries;
      const jobId = jobs.start({
        kind: 'originals',
        items: entries.map(({ key }) => ({ key })),
        work: async (hooks) => {
          try {
            return await sendOriginals({ entries, hooks });
          } finally {
            sending = [];
            end();
            sweep();
          }
        },
      });
      return { jobId };
    } catch (error) {
      end();
      throw error;
    }
  };

  return { startPhotos, startOriginals, discardWhere, sweep };
};
