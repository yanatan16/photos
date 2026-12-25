import { test } from 'node:test';
import assert from 'node:assert/strict';
import { albumHash, albumSlugFromHash, albumStatus, applyEdits, discardText, fullName, imageUrl, nameOfSlug, unsentCopyWarning } from './albums.js';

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

// ── what a delete takes from this Mac ─────────────────────────────────────────

const entry = (key) => ({ id: key, key });
const trip = (photos, extra = {}) => ({ id: 'trip', draft: photos.length === 0, photos, ...extra });
const waiting = (name) => photo(`trip/${name}`, { waiting: true, hasOriginal: false });

test('says nothing when no full-size file is waiting', () => {
  const album = trip([photo('trip/a.jpg')]);
  assert.equal(unsentCopyWarning(album.photos, [entry('other/a.jpg'), entry('trip-2/a.jpg')], 'trip'), null);
});

test('warns about one photo whose full size is waiting or was interrupted', () => {
  const warning = '1 full-size file has not been uploaded yet. Any copy of it that the admin made is removed from this Mac for good.';
  assert.equal(unsentCopyWarning([waiting('a.jpg')], [], 'trip', 'trip/a.jpg'), warning);
  assert.equal(unsentCopyWarning([photo('trip/a.jpg')], [entry('trip/a.jpg'), entry('trip/b.jpg')], 'trip', 'trip/a.jpg'), warning);
});

test('counts each photo of an album once, waiting or interrupted', () => {
  const photos = [waiting('a.jpg'), waiting('b.jpg'), photo('trip/c.jpg')];
  assert.equal(
    unsentCopyWarning(photos, [entry('trip/b.jpg'), entry('trip/new.jpg')], 'trip'),
    '3 full-size files have not been uploaded yet. Any copies of them that the admin made are removed from this Mac for good.',
  );
});

test('warns for a draft, of which nothing is in S3', () => {
  assert.match(unsentCopyWarning([], [entry('trip/a.jpg'), entry('trip/b.jpg')], 'trip'), /^2 full-size files/);
});

test('discarding removes the copies for good, apart from what is already waiting', () => {
  assert.equal(
    discardText([entry('trip/a.jpg')], trip([])),
    'The admin removes its copy from this Mac for good and does not upload it to Trip.',
  );
  assert.equal(
    discardText([entry('trip/a.jpg'), entry('trip/b.jpg')], trip([waiting('b.jpg')])),
    'The admin removes its copies from this Mac for good and does not upload them to Trip.'
      + ' The exception: 1 full-size file already waiting to upload stays waiting.',
  );
});
