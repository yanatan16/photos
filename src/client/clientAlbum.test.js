import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  albumIdFromPath, createRecheck, formatSize, loadAlbum, openAlbum, readyZip, unlock,
} from './clientAlbum.js';

const ID = 'AbCdEfGhIjKlMnOpQrSt_-';
const album = { name: 'Smith Family', photos: [], zip: null };

// Answers each request with the next reply, and keeps what was asked.
const fakeFetch = (...replies) => {
  const requests = [];
  const fetchImpl = async (...args) => {
    requests.push(args);
    const { status, body = null } = replies.shift();
    return new Response(body && JSON.stringify(body), { status });
  };
  return { fetchImpl, requests };
};
const offline = async () => { throw new TypeError('fetch failed'); };

test('albumIdFromPath reads the id, with or without a slash at the end', () => {
  assert.equal(albumIdFromPath(`/client/${ID}`), ID);
  assert.equal(albumIdFromPath(`/client/${ID}/`), ID);
});

test('albumIdFromPath is null for anything but one whole id', () => {
  const paths = [
    '/', '/client', '/client/', '/client.html', `/${ID}`, `/album/${ID}`, `/client/${ID}/more`,
    `/client/${ID.slice(1)}`, `/client/${ID}A`, `/client/${ID.slice(1)}.`, `/client/${ID.slice(3)}%20`,
  ];
  for (const path of paths) assert.equal(albumIdFromPath(path), null, path);
});

test('loadAlbum returns the album, bypassing the browser cache', async () => {
  const { fetchImpl, requests } = fakeFetch({ status: 200, body: album });
  assert.deepEqual(await loadAlbum(ID, fetchImpl), { status: 'ready', album });
  assert.deepEqual(requests, [[`/p/${ID}/album.json`, { cache: 'no-store' }]]);
});

test('loadAlbum says locked on a 403', async () => {
  assert.deepEqual(await loadAlbum(ID, fakeFetch({ status: 403 }).fetchImpl), { status: 'locked' });
});

test('loadAlbum throws on anything else unexpected', async () => {
  for (const status of [404, 500, 503]) {
    await assert.rejects(loadAlbum(ID, fakeFetch({ status }).fetchImpl), new RegExp(`HTTP ${status}`));
  }
  for (const body of [{}, { photos: 'none' }]) {
    await assert.rejects(loadAlbum(ID, fakeFetch({ status: 200, body }).fetchImpl), /photos/);
  }
  await assert.rejects(loadAlbum(ID, offline), /fetch failed/);
});

test('unlock posts the id and password as JSON', async () => {
  const { fetchImpl, requests } = fakeFetch({ status: 204 });
  await unlock(ID, 'four random words here', fetchImpl);

  const [[url, { method, headers, body }]] = requests;
  assert.equal(url, '/api/unlock');
  assert.equal(method, 'POST');
  assert.equal(new Headers(headers).get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(body), { id: ID, password: 'four random words here' });
});

test('unlock tells right, wrong and too many tries apart', async () => {
  for (const [status, expected] of [[204, 'ok'], [403, 'wrong'], [429, 'busy']]) {
    assert.equal(await unlock(ID, 'words', fakeFetch({ status }).fetchImpl), expected);
  }
});

test('unlock throws on any other reply, and when the network fails', async () => {
  for (const status of [200, 500, 503]) {
    await assert.rejects(unlock(ID, 'words', fakeFetch({ status }).fetchImpl), new RegExp(`HTTP ${status}`));
  }
  await assert.rejects(unlock(ID, 'words', offline), /fetch failed/);
});

test('openAlbum unlocks, then loads', async () => {
  const { fetchImpl, requests } = fakeFetch({ status: 204 }, { status: 200, body: album });
  assert.deepEqual(await openAlbum(ID, 'words', fetchImpl), { status: 'ready', album });
  assert.deepEqual(requests.map(([url]) => url), ['/api/unlock', `/p/${ID}/album.json`]);
});

test('openAlbum does not load the album after a refusal', async () => {
  for (const [status, expected] of [[403, 'wrong'], [429, 'busy']]) {
    const { fetchImpl, requests } = fakeFetch({ status });
    assert.deepEqual(await openAlbum(ID, 'words', fetchImpl), { status: expected });
    assert.equal(requests.length, 1);
  }
});

test('openAlbum blames cookies when a right password leaves the album locked', async () => {
  const { fetchImpl } = fakeFetch({ status: 204 }, { status: 403 });
  assert.deepEqual(await openAlbum(ID, 'words', fetchImpl), { status: 'cookies' });
});

test('openAlbum throws when either step fails', async () => {
  await assert.rejects(openAlbum(ID, 'words', fakeFetch({ status: 503 }).fetchImpl), /HTTP 503/);
  await assert.rejects(
    openAlbum(ID, 'words', fakeFetch({ status: 204 }, { status: 500 }).fetchImpl), /HTTP 500/);
});

test('formatSize shows whole megabytes, and gigabytes to one decimal', () => {
  const MB = 1024 ** 2;
  assert.equal(formatSize(48 * MB), '48 MB');
  assert.equal(formatSize(47.6 * MB), '48 MB');
  assert.equal(formatSize(1.2 * 1024 * MB), '1.2 GB');
  assert.equal(formatSize(12 * 1024 * MB), '12.0 GB');
});

test('formatSize never shows 0 MB or 1024 MB', () => {
  assert.equal(formatSize(1000), '1 MB');
  assert.equal(formatSize(1023.4 * 1024 ** 2), '1023 MB');
  assert.equal(formatSize(1023.6 * 1024 ** 2), '1.0 GB');
});

test('readyZip names the file to download', () => {
  const zip = { state: 'ready', url: `/p/${ID}/full/0123456789abcdef/smith-family.zip`, size: 5000 };
  assert.deepEqual(readyZip({ ...album, zip }), {
    url: zip.url, filename: 'smith-family.zip', size: 5000,
  });
});

test('readyZip is null until there is a finished zip', () => {
  assert.equal(readyZip(album), null);
  for (const state of ['building', 'failed']) {
    assert.equal(readyZip({ ...album, zip: { state, url: null, size: null } }), null);
  }
});

// A load that the test finishes by hand.
const heldLoad = () => {
  const loads = [];
  const load = () => new Promise((resolve, reject) => loads.push({ resolve, reject }));
  return { load, loads };
};

test('recheck loads once for everything that asks at the same time', async () => {
  const { load, loads } = heldLoad();
  const recheck = createRecheck(load);

  const answers = [recheck.now(), recheck.afterImageError('a.jpg'), recheck.afterImageError('b.jpg')];
  assert.equal(loads.length, 1);
  loads[0].resolve({ status: 'locked' });
  await Promise.all(answers);
  assert.deepEqual(await answers[0], { status: 'locked' });

  recheck.now();
  assert.equal(loads.length, 2);
});

test('recheck asks only once about the same failing image', async () => {
  let loads = 0;
  const recheck = createRecheck(async () => {
    loads += 1;
    return { status: 'ready', album };
  });

  await recheck.afterImageError('a.jpg');
  await recheck.afterImageError('a.jpg');
  assert.equal(loads, 1);
  await recheck.afterImageError('b.jpg');
  assert.equal(loads, 2);
});

test('recheck reports a failed load as unknown, and can ask again', async () => {
  const replies = [offline, async () => ({ status: 'locked' })];
  const recheck = createRecheck(() => replies.shift()());

  assert.deepEqual(await recheck.now(), { status: 'unknown' });
  assert.deepEqual(await recheck.now(), { status: 'locked' });
});
