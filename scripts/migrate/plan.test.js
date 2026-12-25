import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCopy, compareListings, changedKeys, assertBeforeCutover } from './plan.js';

const EARLY = new Date('2026-01-01T00:00:00Z');
const LATE = new Date('2026-06-01T00:00:00Z');

const object = (Key, Size = 10, LastModified = EARLY) => ({ Key, Size, LastModified });
const keys = (objects) => objects.map(o => o.Key);

test('copies objects missing from the destination', () => {
  const plan = planCopy([object('italy/a.jpg'), object('ute-100-2026/DSCF4036 1.jpg')], []);
  assert.deepEqual(keys(plan.copy), ['italy/a.jpg', 'ute-100-2026/DSCF4036 1.jpg']);
  assert.deepEqual(plan.extra, []);
});

test('skips an object already copied with the same size', () => {
  const plan = planCopy([object('italy/a.jpg')], [object('italy/a.jpg', 10, LATE)]);
  assert.deepEqual(plan, { copy: [], extra: [] });
});

test('recopies when the size differs or the source is newer', () => {
  const plan = planCopy(
    [object('italy/a.jpg', 11), object('italy/b.jpg', 10, LATE)],
    [object('italy/a.jpg', 10, LATE), object('italy/b.jpg', 10, EARLY)],
  );
  assert.deepEqual(keys(plan.copy), ['italy/a.jpg', 'italy/b.jpg']);
});

test('always recopies the four root JSON files', () => {
  const names = ['favorites.json', 'album-covers.json', 'lens-overrides.json', 'exif-cache.json'];
  const plan = planCopy(names.map(name => object(name)), names.map(name => object(name, 10, LATE)));
  assert.deepEqual(keys(plan.copy), names);
});

test('lists photos deleted from the source as extra', () => {
  const plan = planCopy(
    [object('italy/a.jpg')],
    [object('italy/a.jpg', 10, LATE), object('italy/b.jpg'), object('italy/.web/b.jpg')],
  );
  assert.deepEqual(plan.extra, ['italy/b.jpg', 'italy/.web/b.jpg']);
});

test('never lists data/ or albums.json as extra, since only S3 has them', () => {
  const plan = planCopy([object('italy/a.jpg')], [object('data/photos.json'), object('albums.json')]);
  assert.deepEqual(plan.extra, []);
});

test('never copies over data/ or albums.json', () => {
  const plan = planCopy([object('data/photos.json'), object('albums.json')], []);
  assert.deepEqual(plan.copy, []);
});

test('compareListings reports missing, resized and extra keys', () => {
  const result = compareListings(
    [object('italy/a.jpg'), object('italy/b.jpg', 11), object('favorites.json')],
    [object('italy/b.jpg'), object('favorites.json'), object('italy/c.jpg'), object('albums.json')],
  );
  assert.deepEqual(result, {
    missing: ['italy/a.jpg'],
    differing: ['italy/b.jpg'],
    extra: ['italy/c.jpg'],
    reserved: [],
  });
});

test('compareListings reports source keys that only S3 may have', () => {
  const both = [object('italy/a.jpg'), object('data/photos.json'), object('albums.json')];
  assert.deepEqual(compareListings(both, both).reserved, ['data/photos.json', 'albums.json']);
  assert.deepEqual(compareListings([object('italy/a.jpg')], both).reserved, []);
});

test('changedKeys finds what was replaced or removed between two listings', () => {
  const before = ['same', 'etag', 'date', 'gone'].map(name => ({ ...object(`italy/${name}.jpg`), ETag: '"1"' }));
  const after = [
    { ...before[0], LastModified: new Date(EARLY) },
    { ...before[1], ETag: '"2"' },
    { ...before[2], LastModified: LATE },
    // Not a change to anything copied: it is reported as missing from S3.
    object('italy/new.jpg'),
  ];
  assert.deepEqual(changedKeys(before, after), ['italy/etag.jpg', 'italy/date.jpg', 'italy/gone.jpg']);
});

test('assertBeforeCutover allows any other host', () => {
  assertBeforeCutover('https://d111111abcdef8.cloudfront.net');
});

// And never what to set to get past the check.
const assertSaysMoved = ({ message }) => {
  assert.match(message, /finished on 2026-12-24\. S3 is the newer side/);
  assert.doesNotMatch(message, /CloudFront|should be/i);
};

test('assertBeforeCutover refuses the live host however it is written', () => {
  for (const url of [
    'https://photos.joneisen.me',
    'https://photos.joneisen.me/',
    'HTTPS://Photos.JonEisen.me/some/path/',
    'http://photos.joneisen.me:8080',
    'https://photos.joneisen.me.',
  ]) {
    assert.throws(
      () => assertBeforeCutover(url),
      (error) => {
        assert.match(error.message, /already moved to AWS.*overwrite newer favorites, covers and photos/s, url);
        assertSaysMoved(error);
        return true;
      },
    );
  }
});

test('assertBeforeCutover refuses when it cannot tell', () => {
  for (const url of [undefined, '', 'photos.joneisen.me', 'photos.joneisen.me:443', 'not a url']) {
    assert.throws(() => assertBeforeCutover(url), (error) => {
      assert.match(error.message, /PHOTOS_PUBLIC_URL is missing or not a URL/, String(url));
      assertSaysMoved(error);
      return true;
    });
  }
});
