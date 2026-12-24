import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPhotos } from './loadPhotos.js';

const respond = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });

const album = { id: 'fall-2026', name: 'Fall 2026', photos: [] };
const photo = { url: 'https://photos.example.com/fall-2026/a.jpg' };

test('returns albums and favorites', async () => {
  const requests = [];
  const fetchImpl = async (...args) => {
    requests.push(args);
    return respond({ albums: [album], favorites: [photo] })();
  };

  assert.deepEqual(await loadPhotos(fetchImpl), { albums: [album], favorites: [photo] });
  assert.deepEqual(requests, [['/data/photos.json', { cache: 'no-cache' }]]);
});

test('favorites default to an empty list', async () => {
  const { favorites } = await loadPhotos(respond({ albums: [album] }));
  assert.deepEqual(favorites, []);
});

test('rejects on a non-200 response', async () => {
  await assert.rejects(loadPhotos(respond({ albums: [] }, 503)), /HTTP 503/);
});

test('rejects when albums is missing or not a list', async () => {
  for (const body of [{}, { albums: {} }, { albums: 'none' }, null]) {
    await assert.rejects(loadPhotos(respond(body)), /albums/);
  }
});

test('rejects when the network fails', async () => {
  const offline = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(loadPhotos(offline), /fetch failed/);
});
