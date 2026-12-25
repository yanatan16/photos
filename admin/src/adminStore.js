import { applyEdits } from './albums.js';
import { IDLE_POLL_MS, hasFinishedWork, pollDelay } from './status.js';
import { sendBatch } from './uploadBatch.js';

// Everything the page knows, and every action it can take, without React.

const EMPTY = {
  // As the server last gave them, and the edits it has not confirmed.
  albums: null,
  edits: [],
  status: null,
  // Names of the actions under way, so that none is sent twice.
  busy: new Set(),
  // Files being added: { album, phase, done, total, keys }, where the phase is
  // 'reading' while a folder is read, then 'copying'.
  drop: null,
  // Names already in the album: { album, names, answer }.
  question: null,
  // Each stays until dismissed: { id, title, text, problems }.
  notices: [],
  // Why the albums or the status could not be read.
  problem: null,
  signIn: null,
  isStopped: false,
  // Jobs that this page saw running, and those whose result was dismissed.
  seenJobs: new Set(),
  dismissedJobs: new Set(),
  // Photo key → the job that last uploaded it.
  versions: {},
};

const HAS_BANNER = new Set(['stopped', 'sign-in']);

const isSame = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const uploadedIn = (jobs) => Object.fromEntries(jobs
  .filter(({ kind, state }) => kind === 'photos' && state !== 'running')
  .flatMap(({ id, items }) => items.filter(({ state }) => state === 'done').map(({ key }) => [key, id])));

export const createAdminStore = ({
  api,
  setTimer = (run, ms) => setTimeout(run, ms),
  clearTimer = (timer) => clearTimeout(timer),
}) => {
  let snapshot = EMPTY;
  const listeners = new Set();

  const set = (change) => {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) listener();
  };

  // ── notices ─────────────────────────────────────────────────────────────────

  let lastNotice = 0;

  const notify = (notice) => {
    lastNotice += 1;
    set({ notices: [...snapshot.notices, { id: lastNotice, ...notice }] });
  };

  const warn = ({ warning }) => {
    if (warning) notify({ title: 'Done, with a warning', text: warning });
  };

  // What has a banner of its own needs no notice for each action it stopped.
  const reportFailure = (title, error) => {
    if (!HAS_BANNER.has(error.code)) notify({ title, text: error.message });
  };

  // ── talking to the server ───────────────────────────────────────────────────

  // Any answer, a refusal too, shows that the admin is running.
  const noteAnswer = () => {
    if (!snapshot.isStopped) return;
    set({ isStopped: false });
    reload();
  };

  const ask = async (request) => {
    try {
      const answer = await request();
      noteAnswer();
      return answer;
    } catch (error) {
      if (error.code === 'stopped') {
        if (!snapshot.isStopped) set({ isStopped: true });
        throw error;
      }
      if (error.code === 'sign-in') set({ signIn: { message: error.message, command: error.command } });
      noteAnswer();
      throw error;
    }
  };

  const noteProblem = (from, error) => {
    if (HAS_BANNER.has(error.code)) return;
    const problem = { from, text: error.message };
    if (!isSame(problem, snapshot.problem)) set({ problem });
  };

  // ── the status ──────────────────────────────────────────────────────────────

  let requests = 0;
  let newestApplied = 0;

  // `order` is when it was asked for: a slow answer must not undo a newer one.
  const applyStatus = (status, order) => {
    if (order < newestApplied) return;
    newestApplied = order;
    const previous = snapshot.status;
    // Nothing is drawn again for a poll that brings nothing new.
    if (isSame(previous, status)) return;

    const running = status.jobs.filter(({ state }) => state === 'running').map(({ id }) => id);
    set({
      status,
      seenJobs: new Set([...snapshot.seenJobs, ...running]),
      versions: { ...snapshot.versions, ...uploadedIn(status.jobs) },
    });
    if (previous && hasFinishedWork(previous, status)) reload();
  };

  let timer = null;

  const refreshStatus = async () => {
    clearTimer(timer);
    requests += 1;
    const order = requests;
    try {
      const status = await ask(api.status);
      applyStatus(status, order);
      if (snapshot.problem?.from === 'status') {
        set({ problem: null });
        reload();
      }
      // Not while polling quickly, as it reads the whole bucket.
      if (snapshot.problem?.from === 'state' && pollDelay(status) === IDLE_POLL_MS) reload();
    } catch (error) {
      noteProblem('status', error);
    } finally {
      clearTimer(timer);
      timer = setTimer(refreshStatus, pollDelay(snapshot.status));
    }
  };

  // ── the albums ──────────────────────────────────────────────────────────────

  let loading = null;
  let wanted = 0;

  // Asks again if something changed meanwhile, as the answer may be older than that.
  const load = async () => {
    let asked;
    do {
      asked = wanted;
      requests += 1;
      const order = requests;
      try {
        const { albums, ...status } = await ask(api.state);
        if (asked === wanted) set({ albums, problem: null, signIn: null });
        applyStatus(status, order);
      } catch (error) {
        noteProblem('state', error);
      }
    } while (asked !== wanted);
    loading = null;
  };

  // Resolves once the albums have been read, or could not be.
  function reload() {
    wanted += 1;
    loading ??= load();
    return loading;
  }

  // ── actions ─────────────────────────────────────────────────────────────────

  // Does nothing if the same action is under way already.
  const once = async (name, work) => {
    if (snapshot.busy.has(name)) return undefined;
    set({ busy: new Set([...snapshot.busy, name]) });
    try {
      return await work();
    } finally {
      set({ busy: new Set([...snapshot.busy].filter(other => other !== name)) });
    }
  };

  // Shows the edit at once, and takes it back if it could not be saved.
  const edit = (name, change, request, failure) => once(name, async () => {
    const without = () => snapshot.edits.filter(other => other !== change);
    set({ edits: [...snapshot.edits, change] });
    try {
      const answer = await ask(request);
      set({ albums: applyEdits(snapshot.albums, [change]), edits: without() });
      if (loading) wanted += 1;
      warn(answer);
    } catch (error) {
      set({ edits: without() });
      reportFailure(failure, error);
      reload();
    }
    refreshStatus();
  });

  // For buttons whose failure has nowhere else to show.
  const reported = async (name, failure, work) => {
    await once(name, async () => {
      try {
        await work();
      } catch (error) {
        reportFailure(failure, error);
      }
      // Before the button works again, so that it shows what is now under way.
      await refreshStatus();
    });
  };

  // For dialogs, which show the failure themselves. The albums are read again after
  // one too, because part of the work may have been done.
  const wholeAlbum = async (name, request) => {
    if (snapshot.busy.has(name)) throw new Error('A change to this album is already under way. Try again when it is done.');
    return once(name, async () => {
      try {
        const answer = await ask(request);
        warn(answer);
        await reload();
        return answer;
      } catch (error) {
        reload();
        throw error;
      } finally {
        refreshStatus();
      }
    });
  };

  const askToReplace = (album) => (names) => new Promise((resolve) => {
    set({
      question: {
        album,
        names,
        answer: (isAgreed) => {
          set({ question: null });
          resolve(isAgreed);
        },
      },
    });
  });

  const namesIn = (album) => {
    const found = applyEdits(snapshot.albums, snapshot.edits)?.find(({ id }) => id === album);
    return new Set(found?.photos.map(({ filename }) => filename));
  };

  const copyIn = async ({ album, files, refused = [] }) => {
    if (files.length + refused.length === 0) {
      notify({ title: 'Nothing was added', text: 'There were no files in what you dropped.' });
      return;
    }
    set({ drop: { ...snapshot.drop, keys: new Set(files.map(({ name }) => `${album}/${name}`)) } });

    const result = await sendBatch({
      files,
      album,
      existingNames: namesIn(album),
      api: { stagePhoto: (photo) => ask(() => api.stagePhoto(photo)), startUpload: (upload) => ask(() => api.startUpload(upload)) },
      confirmReplace: askToReplace(album),
      onProgress: (progress) => set({ drop: { ...snapshot.drop, phase: 'copying', ...progress } }),
    });

    const problems = [...refused, ...result.refused];
    if (problems.length > 0) notify({ title: 'Some files were not added', album, problems });
    if (result.startError) reportFailure('The upload did not start', result.startError);
    // While the drop is still known, so that its photos are never taken for
    // interrupted ones.
    await refreshStatus();
    // A new album may have been waiting for these.
    reload();
  };

  // `dropped` is { files, refused }, or a promise of it while a folder is read. One
  // drop at a time: this one is claimed before that, so that no other gets in.
  const dropFiles = async ({ album, dropped }) => {
    const reading = Promise.resolve(dropped).catch(() => null);
    if (snapshot.drop) {
      notify({
        title: 'Those files were not added',
        text: 'The ones before them are still being copied in. Add these again when that is done.',
      });
      return;
    }
    set({ drop: { album, phase: 'reading', keys: new Set(), done: 0, total: 0 } });
    try {
      const read = await reading;
      if (read) await copyIn({ album, ...read });
      else {
        notify({
          title: 'The dropped files could not be read',
          text: 'Check that the disk they are on is connected, then drop them again.',
        });
      }
    } finally {
      set({ drop: null });
    }
  };

  const publish = () => reported('publish', 'The albums were not published', () => ask(api.publish));

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start: () => {
      reload();
      refreshStatus();
    },
    stop: () => { clearTimer(timer); },

    reload,
    refreshStatus,
    reportFailure,
    dismiss: (id) => set({ notices: snapshot.notices.filter(notice => notice.id !== id) }),
    dismissJob: (id) => set({ dismissedJobs: new Set([...snapshot.dismissedJobs, id]) }),

    // Reading the albums needs the sign-in, so it shows whether there is one.
    trySignIn: () => once('sign-in', async () => {
      await reload();
      if (!snapshot.signIn && !snapshot.isStopped && snapshot.status?.publish.code === 'sign-in') await publish();
    }),

    setFavorite: ({ key, filename }, value) => edit(
      `favorite:${key}`, { type: 'favorite', key, value }, () => api.setFavorite(key, value),
      `${filename} was not ${value ? 'added to' : 'removed from'} favorites`,
    ),
    setCover: ({ key, filename }, album) => edit(
      `cover:${album}`, { type: 'cover', key }, () => api.setCover(key), `${filename} was not made the cover`,
    ),
    deletePhoto: ({ key, filename }) => edit(
      `delete:${key}`, { type: 'delete', key }, () => api.deletePhoto(key), `Deleting ${filename} did not finish`,
    ),

    previewName: (name) => ask(() => api.previewName(name)),
    createAlbum: (name) => wholeAlbum('create', () => api.createAlbum(name)),
    renameAlbum: (slug, name) => wholeAlbum(`album:${slug}`, () => api.renameAlbum(slug, name)),
    deleteAlbum: (slug) => wholeAlbum(`album:${slug}`, () => api.deleteAlbum(slug)),
    finishRename: () => wholeAlbum('finish-rename', api.finishRename).catch((error) => {
      reportFailure('The rename is still not finished', error);
    }),

    dropFiles,
    startUpload: ({ album, ids }) => reported(
      `uploads:${album}`, 'The upload did not start', () => ask(() => api.startUpload({ album, ids })),
    ),
    discardUploads: ({ album, ids }) => reported(`uploads:${album}`, 'The photos were not discarded', async () => {
      await ask(() => api.discardUploads(ids));
      reload();
    }),
    startOriginals: () => reported('originals', 'The originals were not uploaded', () => ask(api.startOriginals)),
    publish,
  };
};
