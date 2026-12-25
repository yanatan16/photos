import { test } from 'node:test';
import assert from 'node:assert/strict';
import { albumHash, albumSlugFromHash, albumStatus, applyEdits, fullName, imageUrl, nameOfSlug } from './albums.js';

const photo = (key, extra = {}) => ({ key, thumbnail: `/t/${key}`, favorite: false, isCover: false, waiting: false, hasOriginal: true, ...extra });

const lake = {
  id: 'lake', cover: '/t/lake/a.jpg', count: 2, waiting: 1, missingOriginals: 0,
  photos: [photo('lake/a.jpg', { isCover: true }), photo('lake/b.jpg', { waiting: true, hasOriginal: false })],
};
const city = { id: 'city', cover: null, count: 0, waiting: 0, missingOriginals: 0, photos: [] };

test('says what an album is waiting for', () => {
  const status = (album) => albumStatus({ draft: false, waiting: 0, missingOriginals: 0, ...album });
  assert.equal(status({ draft: true }), 'not uploaded yet');
  assert.equal(status({}), 'ready');
  assert.equal(status({ waiting: 12 }), '12 waiting');
  assert.equal(status({ missingOriginals: 3 }), '3 missing full size');
  assert.equal(status({ waiting: 12, missingOriginals: 3 }), '12 waiting, 3 missing full size');
});

test('shows a favorite before it is saved, and leaves other albums and photos as they are', () => {
  const [edited, other] = applyEdits([lake, city], [{ type: 'favorite', key: 'lake/b.jpg', value: true }]);
  assert.equal(edited.photos[1].favorite, true);
  // The same objects, so that nothing else is drawn again.
  assert.equal(edited.photos[0], lake.photos[0]);
  assert.equal(other, city);
  assert.equal(lake.photos[1].favorite, false);
});

test('shows a new cover on the photo and on the album', () => {
  const [edited] = applyEdits([lake], [{ type: 'cover', key: 'lake/b.jpg' }]);
  assert.deepEqual(edited.photos.map(({ isCover }) => isCover), [false, true]);
  assert.equal(edited.cover, '/t/lake/b.jpg');
});

test('takes a deleted photo out of the counts too', () => {
  const [edited] = applyEdits([lake], [{ type: 'delete', key: 'lake/b.jpg' }]);
  assert.deepEqual(edited.photos.map(({ key }) => key), ['lake/a.jpg']);
  assert.equal(edited.count, 1);
  assert.equal(edited.waiting, 0);
});

test('takes a deleted photo without a full size off that count', () => {
  const album = { ...lake, waiting: 0, missingOriginals: 1, photos: [photo('lake/a.jpg', { hasOriginal: false })] };
  assert.equal(applyEdits([album], [{ type: 'delete', key: 'lake/a.jpg' }])[0].missingOriginals, 0);
});

test('an edit to a photo that has gone changes nothing', () => {
  const albums = [lake];
  assert.equal(applyEdits(albums, [{ type: 'cover', key: 'lake/gone.jpg' }])[0], lake);
  assert.equal(applyEdits(null, []), null);
});

test('encodes image addresses, with or without a host', () => {
  assert.equal(imageUrl("/demo-images/lake/.web/Jon's 50% #1?.jpg"), "/demo-images/lake/.web/Jon's%2050%25%20%231%3F.jpg");
  assert.equal(imageUrl('https://photos.example.com/lake/a b.jpg'), 'https://photos.example.com/lake/a%20b.jpg');
  assert.equal(imageUrl('/lake/a.jpg', 'job 1'), '/lake/a.jpg?v=job%201');
});

test('the open album is in the hash', () => {
  assert.equal(albumSlugFromHash(albumHash("jon's 50%")), "jon's 50%");
  for (const hash of ['', '#', '#/', '#/elsewhere', '#/album/', '#/album/%']) assert.equal(albumSlugFromHash(hash), null);
});

test('a full name has the year in front, where it is read from', () => {
  assert.equal(fullName({ name: 'Lake Weekend', year: '2026' }), '2026 Lake Weekend');
  assert.equal(fullName({ name: 'Studio', year: null }), 'Studio');
  assert.equal(nameOfSlug('2026-lake-weekend'), '2026 Lake Weekend');
});
