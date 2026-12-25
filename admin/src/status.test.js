import { test } from 'node:test';
import assert from 'node:assert/strict';
import { typeRefusal } from '../../scripts/photoTypes.js';
import {
  albumBlock, groupByReason, hasFinishedWork, interruptedByAlbum, jobTitle, pollDelay, unsentPhotos, visibleJobs,
} from './status.js';

const status = (extra = {}) => ({
  originals: { count: 0, bytes: 0 }, interrupted: [], jobs: [], publish: { state: 'idle', message: null }, unfinishedRename: null, ...extra,
});
const job = (extra = {}) => ({ id: 'j1', kind: 'photos', album: 'lake', state: 'running', total: 1, done: 0, items: [], message: null, ...extra });

test('polls every second while something runs, otherwise every 10 seconds', () => {
  assert.equal(pollDelay(null), 10_000);
  assert.equal(pollDelay(status()), 10_000);
  assert.equal(pollDelay(status({ jobs: [job({ state: 'failed' })], publish: { state: 'failed' } })), 10_000);
  assert.equal(pollDelay(status({ jobs: [job()] })), 1000);
  assert.equal(pollDelay(status({ publish: { state: 'running' } })), 1000);
});

test('work has finished when a job or publish ends', () => {
  const running = status({ jobs: [job()] });
  assert.equal(hasFinishedWork(running, running), false);
  assert.equal(hasFinishedWork(status(), running), false);
  assert.equal(hasFinishedWork(running, status({ jobs: [job({ state: 'done' })] })), true);
  assert.equal(hasFinishedWork(running, status()), true, 'the admin was restarted');
  assert.equal(hasFinishedWork(status(), status({ jobs: [job({ state: 'failed' })] })), true, 'too quick to be seen running');
  assert.equal(hasFinishedWork(status({ publish: { state: 'running' } }), status()), true);
  assert.equal(hasFinishedWork(status(), status({ publish: { state: 'failed' } })), true);
});

const entries = [{ id: '1', key: 'lake/a.jpg' }, { id: '2', key: 'lake/b.jpg' }, { id: '3', key: 'city/c.jpg' }];

test('groups interrupted photos by album', () => {
  assert.deepEqual(interruptedByAlbum(status({ interrupted: entries })), [
    { album: 'lake', entries: entries.slice(0, 2) }, { album: 'city', entries: entries.slice(2) },
  ]);
});

test("this page's own drop is not interrupted", () => {
  const drop = { keys: new Set(['lake/a.jpg']) };
  assert.deepEqual(interruptedByAlbum(status({ interrupted: entries.slice(0, 1) }), drop), []);
});

test('photos of a failed job are offered there, and not twice', () => {
  const failed = job({ state: 'failed', items: [{ id: '1', key: 'lake/a.jpg', state: 'failed' }, { id: '9', key: 'lake/z.jpg', state: 'done' }] });
  const now = status({ interrupted: entries, jobs: [failed] });
  assert.deepEqual(unsentPhotos(failed, now), [entries[0]]);
  assert.deepEqual(interruptedByAlbum(now).map(group => group.entries.map(({ id }) => id)), [['2'], ['3']]);
});

test('shows jobs that run, that need attention, or that this page saw run', () => {
  const jobs = [
    job({ id: 'running' }), job({ id: 'failed', state: 'failed' }), job({ id: 'warned', state: 'done', message: 'Old copies.' }),
    job({ id: 'seen', state: 'done' }), job({ id: 'old', state: 'done' }), job({ id: 'dismissed', state: 'failed' }),
  ];
  const shown = visibleJobs(status({ jobs }), { seenJobs: new Set(['seen', 'dismissed']), dismissedJobs: new Set(['dismissed']) });
  assert.deepEqual(shown.map(({ id }) => id), ['running', 'failed', 'warned', 'seen']);
});

test('says why an album cannot be changed', () => {
  assert.equal(albumBlock('lake', { status: status(), drop: null }), null);
  assert.equal(albumBlock('lake', { status: status(), drop: { album: 'lake' } }), 'copying');
  assert.equal(albumBlock('city', { status: status(), drop: { album: 'lake' } }), null);
  assert.equal(albumBlock('lake', { status: status({ jobs: [job()] }), drop: null }), 'uploading');
  assert.equal(albumBlock('lake', { status: status({ jobs: [job({ state: 'failed' })] }), drop: null }), null);
  const originals = job({ kind: 'originals', album: null, items: [{ key: 'lake/a.jpg' }] });
  assert.equal(albumBlock('lake', { status: status({ jobs: [originals] }), drop: null }), 'uploading');
  assert.equal(albumBlock('city', { status: status({ jobs: [originals] }), drop: null }), null);
  const renaming = status({ unfinishedRename: { from: 'lake', to: 'city' }, jobs: [job()] });
  assert.equal(albumBlock('lake', { status: renaming, drop: null }), 'renaming');
  assert.equal(albumBlock('city', { status: renaming, drop: null }), 'renaming');
  assert.equal(albumBlock('lake', { status: null, drop: null }), null);
});

test('a running upload blocks more than a copy does, so it comes first', () => {
  assert.equal(albumBlock('lake', { status: status({ jobs: [job()] }), drop: { album: 'lake' } }), 'uploading');
});

test('many refused files of one type are counted, not named', () => {
  const refused = (total, type) => Array.from({ length: total }, (_, i) => ({ name: `${i}.${type}`, reason: typeRefusal(`${i}.${type}`) }));
  assert.deepEqual(groupByReason([...refused(212, 'CR3'), ...refused(1, 'xmp'), { name: 'a.jpg', reason: 'Full.' }]), [
    { reason: '212 CR3 files were skipped. Use JPEG, PNG, GIF, WebP or AVIF files.', names: [] },
    { reason: typeRefusal('0.xmp'), names: [] },
    { reason: 'Full.', names: ['a.jpg'] },
  ]);
  assert.equal(groupByReason(refused(3, 'CR3')).length, 3);
});

test('files with one reason are listed under it once', () => {
  assert.deepEqual(groupByReason([
    { name: 'a.jpg', reason: 'Signed out.' }, { name: 'b.cr2', reason: '"b.cr2" is not supported.' }, { name: 'c.jpg', reason: 'Signed out.' },
  ]), [
    { reason: 'Signed out.', names: ['a.jpg', 'c.jpg'] },
    // The reason names the file already.
    { reason: '"b.cr2" is not supported.', names: [] },
  ]);
});

test('names a job by what happened', () => {
  const title = (extra) => jobTitle(job(extra), 'Lake');
  assert.equal(title({ total: 2 }), 'Uploading 2 photos to Lake');
  assert.equal(title({ state: 'done' }), 'Uploaded 1 photo to Lake');
  assert.equal(title({ state: 'failed', items: [{ state: 'failed' }] }), '1 photo was not uploaded to Lake');
  assert.equal(title({ state: 'failed', items: [{ state: 'done' }] }), 'The upload to Lake is not finished');
  assert.equal(title({ kind: 'originals', total: 3 }), 'Uploading 3 originals');
  assert.equal(title({ kind: 'originals', state: 'failed', items: [{ state: 'failed' }, { state: 'failed' }] }), '2 originals were not uploaded');
});
