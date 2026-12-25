import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminStore } from './adminStore.js';
import { applyEdits } from './albums.js';

const photo = (name, extra = {}) => ({ key: `lake/${name}`, filename: name, thumbnail: name, favorite: false, isCover: false, hasOriginal: true, waiting: false, ...extra });
const idle = () => ({ originals: { count: 0, bytes: 0 }, stagedBytes: 0, interrupted: [], jobs: [], publish: { state: 'idle', message: null }, unfinishedRename: null });
const albumsWith = (extra) => [{ id: 'lake', name: 'Lake', year: null, count: 1, waiting: 0, missingOriginals: 0, photos: [photo('a.jpg', extra)] }];

const signedOut = () => Object.assign(new Error('Sign in, then try again.'), { code: 'sign-in', command: 'aws login' });
const stopped = () => Object.assign(new Error('The admin has stopped.'), { code: 'stopped' });

const deferred = () => {
  const own = {};
  own.promise = new Promise((resolve, reject) => { Object.assign(own, { resolve, reject }); });
  return own;
};
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => { setImmediate(resolve); }); };

// A server whose answers the test sets, and a clock that the test moves.
const setUp = async (overrides = {}) => {
  const server = { status: idle(), albums: albumsWith(), calls: [] };
  const answer = (name, value) => async (...args) => {
    server.calls.push([name, ...args]);
    return value();
  };
  const api = {
    state: answer('state', () => ({ albums: server.albums, ...server.status })),
    status: answer('status', () => server.status),
    setFavorite: answer('setFavorite', () => ({})),
    setCover: answer('setCover', () => ({})),
    deletePhoto: answer('deletePhoto', () => ({})),
    publish: answer('publish', () => ({})),
    startUpload: answer('startUpload', () => ({ jobId: 'j' })),
    discardUploads: answer('discardUploads', () => ({})),
    stagePhoto: answer('stagePhoto', () => ({ id: '1' })),
    ...overrides,
  };
  const timer = {};
  const store = createAdminStore({
    api,
    setTimer: (run, ms) => { Object.assign(timer, { run, ms }); return 1; },
    clearTimer: () => {},
  });
  store.start();
  await settle();
  const count = (name) => server.calls.filter(([called]) => called === name).length;
  const shown = () => applyEdits(store.getSnapshot().albums, store.getSnapshot().edits)[0]?.photos[0];
  return { store, api, server, timer, count, shown, now: () => store.getSnapshot() };
};

test('polls slowly while idle and quickly while something runs', async () => {
  const { server, timer } = await setUp();
  assert.equal(timer.ms, 10_000);
  server.status = { ...idle(), publish: { state: 'running', message: null } };
  await timer.run();
  assert.equal(timer.ms, 1000);
});

test('loads the albums again when a publish ends, and not on other polls', async () => {
  const { server, timer, count } = await setUp();
  await timer.run();
  server.status = { ...idle(), publish: { state: 'running', message: null } };
  await timer.run();
  await settle();
  const before = count('state');
  server.status = idle();
  await timer.run();
  await settle();
  assert.equal(count('state'), before + 1);
});

test('a poll that brings nothing new changes nothing', async () => {
  const { store, server, timer } = await setUp();
  let changes = 0;
  store.subscribe(() => { changes += 1; });
  server.status = idle();
  await timer.run();
  assert.equal(changes, 0);
});

test('a favorite shows at once and is sent once', async () => {
  const saving = deferred();
  let sent = 0;
  const { store, shown } = await setUp({ setFavorite: () => { sent += 1; return saving.promise; } });
  store.setFavorite(photo('a.jpg'), true);
  store.setFavorite(photo('a.jpg'), true);
  assert.equal(shown().favorite, true);
  saving.resolve({});
  await settle();
  assert.equal(sent, 1);
  assert.equal(shown().favorite, true);
  assert.equal(store.getSnapshot().busy.size, 0);
});

test('an edit that fails goes back, with the reason', async () => {
  const { store, shown, now } = await setUp({ setFavorite: async () => { throw new Error('S3 said no.'); } });
  await store.setFavorite(photo('a.jpg'), true);
  await settle();
  assert.equal(shown().favorite, false);
  assert.equal(now().notices[0].text, 'S3 said no.');
});

test('albums asked for before an edit was saved do not undo it', async () => {
  const { store, api, server, shown } = await setUp();
  const old = deferred();
  const original = api.state;
  api.state = () => old.promise;
  store.reload();
  await store.setFavorite(photo('a.jpg'), true);
  server.albums = albumsWith({ favorite: true });
  api.state = original;
  old.resolve({ albums: albumsWith(), ...idle() });
  await settle();
  assert.equal(shown().favorite, true);
});

test('a warning is kept until it is dismissed', async () => {
  const { store, now } = await setUp({ deletePhoto: async () => ({ warning: 'Old copies may be shown.' }) });
  await store.deletePhoto(photo('a.jpg'));
  assert.equal(now().notices[0].text, 'Old copies may be shown.');
  store.dismiss(now().notices[0].id);
  assert.deepEqual(now().notices, []);
});

test('shows that the admin has stopped, keeps the albums, and recovers', async () => {
  const { store, api, timer, count, now } = await setUp();
  const { status } = api;
  api.status = async () => { throw stopped(); };
  await timer.run();
  assert.equal(now().isStopped, true);
  assert.equal(now().albums.length, 1);
  assert.deepEqual(now().notices, []);

  const before = count('state');
  api.status = status;
  await timer.run();
  await settle();
  assert.equal(now().isStopped, false);
  assert.equal(count('state'), before + 1);
  assert.equal(store.getSnapshot().problem, null);
});

test('an expired sign-in is one banner, and trying again publishes what was held up', async () => {
  const { store, api, server, count, now } = await setUp();
  const { state } = api;
  api.state = async () => { throw signedOut(); };
  api.setFavorite = async () => { throw signedOut(); };
  await store.setFavorite(photo('a.jpg'), true);
  await settle();
  assert.equal(now().signIn.command, 'aws login');
  assert.deepEqual(now().notices, []);

  await store.trySignIn();
  assert.ok(now().signIn);
  assert.equal(count('publish'), 0);

  api.state = state;
  server.status = { ...idle(), publish: { state: 'failed', message: 'x', code: 'sign-in' } };
  await store.trySignIn();
  assert.equal(now().signIn, null);
  assert.equal(count('publish'), 1);
});

test('a problem with the albums is shown until it is put right', async () => {
  const { store, api, now } = await setUp();
  const { state } = api;
  api.state = async () => { throw new Error('The queue is damaged.'); };
  await store.reload();
  assert.equal(now().problem.text, 'The queue is damaged.');
  assert.equal(now().albums.length, 1);
  api.state = state;
  await store.reload();
  assert.equal(now().problem, null);
});

test("a drop hides its own photos until its upload is known, and reports what was refused", async () => {
  const seen = [];
  const { store, api, server, now } = await setUp();
  api.stagePhoto = async ({ file }) => {
    if (file.name === 'b.jpg') throw new Error('The disk is full.');
    server.status = { ...idle(), interrupted: [{ id: '1', key: 'lake/x.jpg' }] };
    seen.push(now().drop.keys.has('lake/x.jpg'));
    return { id: '1' };
  };
  api.startUpload = async () => {
    server.status = { ...idle(), jobs: [{ id: 'j', kind: 'photos', album: 'lake', state: 'running', items: [{ id: '1', key: 'lake/x.jpg' }] }] };
    return { jobId: 'j' };
  };
  const done = store.dropFiles({ album: 'lake', dropped: { files: [{ name: 'x.jpg' }, { name: 'b.jpg' }], refused: [{ name: 'raw', reason: 'A folder.' }] } });
  await done;
  assert.deepEqual(seen, [true]);
  assert.equal(now().drop, null);
  assert.equal(now().status.jobs.length, 1);
  assert.deepEqual(now().notices.at(-1).problems.map(({ name }) => name), ['raw', 'b.jpg']);
});

test('the question about replacing waits for its answer', async () => {
  const { store, api, now } = await setUp();
  const replaced = [];
  api.stagePhoto = async ({ file, replace }) => {
    if (!replace) throw Object.assign(new Error('It exists.'), { code: 'exists' });
    replaced.push(file.name);
    return { id: '1' };
  };
  const done = store.dropFiles({ album: 'lake', dropped: { files: [{ name: 'c.jpg' }] } });
  await settle();
  assert.deepEqual(now().question.names, ['c.jpg']);
  now().question.answer(true);
  await done;
  assert.equal(now().question, null);
  assert.deepEqual(replaced, ['c.jpg']);
});

test('a photo that was uploaded again is no longer shown from the cache', async () => {
  const { server, timer, now } = await setUp();
  server.status = { ...idle(), jobs: [{ id: 'j7', kind: 'photos', album: 'lake', state: 'done', items: [{ key: 'lake/a.jpg', state: 'done' }] }] };
  await timer.run();
  assert.equal(now().versions['lake/a.jpg'], 'j7');
});

test('an empty folder is said to be empty', async () => {
  const { store, count, now } = await setUp();
  await store.dropFiles({ album: 'lake', dropped: { files: [] } });
  assert.equal(now().notices[0].title, 'Nothing was added');
  assert.equal(count('startUpload'), 0);
});

test('a drop is claimed while its folder is read, and a second one is told to wait', async () => {
  const { store, server, now } = await setUp();
  const reading = deferred();
  const first = store.dropFiles({ album: 'lake', dropped: reading.promise });
  assert.equal(now().drop.phase, 'reading');

  await store.dropFiles({ album: 'lake', dropped: { files: [{ name: 'late.jpg' }] } });
  assert.equal(now().notices.at(-1).title, 'Those files were not added');
  assert.equal(now().drop.phase, 'reading');

  reading.resolve({ files: [{ name: 'c.jpg' }] });
  await first;
  assert.equal(now().drop, null);
  assert.deepEqual(server.calls.filter(([name]) => name === 'stagePhoto').map(([, { file }]) => file.name), ['c.jpg']);
});

test('a drop that cannot be read says so, and lets the next one in', async () => {
  const { store, count, now } = await setUp();
  await store.dropFiles({ album: 'lake', dropped: Promise.reject(new Error('NotFoundError')) });
  assert.equal(now().drop, null);
  assert.equal(now().notices.at(-1).title, 'The dropped files could not be read');
  assert.doesNotMatch(now().notices.at(-1).text, /NotFoundError/);
  await store.dropFiles({ album: 'lake', dropped: { files: [{ name: 'c.jpg' }] } });
  assert.equal(count('stagePhoto'), 1);
});

test('names shown in the album are asked about before anything is sent', async () => {
  const { store, count, now } = await setUp();
  const done = store.dropFiles({ album: 'lake', dropped: { files: [{ name: 'a.jpg' }] } });
  await settle();
  assert.deepEqual(now().question.names, ['a.jpg']);
  assert.equal(count('stagePhoto'), 0);
  now().question.answer(false);
  await done;
  assert.equal(count('stagePhoto'), 0);
});

test('a change to an album that is already being changed fails in words', async () => {
  const deleting = deferred();
  const { store } = await setUp({ deleteAlbum: () => deleting.promise, renameAlbum: assert.fail });
  const first = store.deleteAlbum('lake');
  await assert.rejects(store.renameAlbum('lake', 'x'), /already under way/);
  await assert.rejects(store.deleteAlbum('lake'), /already under way/);
  deleting.resolve({});
  await first;
});

test('a second album is not created while one is, in words about that', async () => {
  const creating = deferred();
  const { store } = await setUp({ createAlbum: () => creating.promise });
  const first = store.createAlbum('Lake');
  await assert.rejects(store.createAlbum('Lake'), /^Error: An album is already being created\. Try again when that is done\.$/);
  creating.resolve({ slug: 'lake' });
  await first;
});

// ── an album delete that was cut off ──────────────────────────────────────────

const unfinished = () => Object.assign(new Error('Deleting "lake" stopped partway: socket hang up'), { code: 'unfinished' });

test('a delete cut off once the album is gone leaves a notice, from which it can be finished', async () => {
  const { store, api, server, count, now } = await setUp({ deleteAlbum: async () => { server.albums = []; throw unfinished(); } });
  await assert.rejects(store.deleteAlbum('lake'), /stopped partway/);
  await settle();

  const [notice, ...others] = now().notices;
  assert.deepEqual(others, []);
  assert.equal(notice.unfinishedDelete, 'lake');
  assert.match(notice.text, /socket hang up/);
  await store.reload();
  assert.equal(now().notices.length, 1);

  await store.finishDelete(notice);
  assert.equal(now().notices.length, 1, 'it failed again');

  const deleted = [];
  api.deleteAlbum = async (slug) => { deleted.push(slug); return {}; };
  await store.finishDelete(now().notices[0]);
  assert.deepEqual([deleted, now().notices], [['lake'], []]);
  assert.equal(count('publish'), 0);
});

test('a delete cut off with the album still there is left to its dialog', async () => {
  const { store, server, now } = await setUp({ deleteAlbum: async () => { throw unfinished(); } });
  await assert.rejects(store.deleteAlbum('lake'), /stopped partway/);
  await settle();
  assert.deepEqual(now().notices, []);

  // Gone since, in some other way.
  server.albums = [];
  await store.reload();
  assert.deepEqual(now().notices, []);
});

test('a delete cut off by an expired sign-in is reported once the albums can be read', async () => {
  const { store, api, server, now } = await setUp({ deleteAlbum: async () => { throw signedOut(); } });
  const { state } = api;
  api.state = async () => { throw signedOut(); };
  await assert.rejects(store.deleteAlbum('lake'));
  await settle();
  assert.deepEqual(now().notices, []);

  server.albums = [];
  api.state = state;
  await store.trySignIn();
  assert.equal(now().notices[0].unfinishedDelete, 'lake');
  assert.doesNotMatch(now().notices[0].text, /Sign in/);
});

test('a failed delete whose dialog was left is not reported twice', async () => {
  const { store, server, now } = await setUp({ deleteAlbum: async () => { server.albums = []; throw unfinished(); } });
  // As the dialog does when it is no longer shown.
  await store.deleteAlbum('lake').catch(error => store.reportFailure('A change you left did not finish', error));
  await settle();
  assert.deepEqual(now().notices.map(({ unfinishedDelete }) => unfinishedDelete), ['lake']);
});

test('finishing a delete never removes a new album of the same name', async () => {
  const { store, api, server, now } = await setUp({ deleteAlbum: async () => { server.albums = []; throw unfinished(); } });
  await assert.rejects(store.deleteAlbum('lake'));
  await settle();

  server.albums = albumsWith();
  api.deleteAlbum = assert.fail;
  await store.finishDelete(now().notices[0]);
  assert.equal(now().notices.length, 1);
  assert.match(now().notices[0].text, /There is an album named Lake again, so nothing was deleted/);
});

test('a failed album read is tried again on the slow poll only', async () => {
  const { store, api, server, timer, now } = await setUp();
  const { state } = api;
  let tries = 0;
  api.state = async () => { tries += 1; throw new Error('The list could not be read.'); };
  await store.reload();
  assert.equal(tries, 1);
  await timer.run();
  await settle();
  assert.equal(tries, 2);

  server.status = { ...idle(), publish: { state: 'running', message: null } };
  await timer.run();
  await timer.run();
  await settle();
  assert.equal(tries, 2);

  server.status = idle();
  api.state = state;
  await timer.run();
  await settle();
  assert.equal(now().problem, null);
});
