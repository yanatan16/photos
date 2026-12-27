import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  accessKey, albumJsonKey, fullKey, isAlbumId, thumbKey, webViewKey, zipFingerprint, zipKey,
} from './clientAlbumFormat.js';

const ID = 'Ab3_-xyz0123456789ABCD';

test('isAlbumId accepts 22 base64url characters', () => {
  assert.equal(isAlbumId(ID), true);
});

test('isAlbumId refuses anything else', () => {
  assert.equal(isAlbumId('a'.repeat(21)), false);
  assert.equal(isAlbumId('a'.repeat(23)), false);
  assert.equal(isAlbumId(`${'a'.repeat(21)}/`), false);
  assert.equal(isAlbumId(`${'a'.repeat(21)}.`), false);
  assert.equal(isAlbumId(`${'a'.repeat(22)}\n`), false);
  assert.equal(isAlbumId(''), false);
  assert.equal(isAlbumId(undefined), false);
  assert.equal(isAlbumId(null), false);
  assert.equal(isAlbumId(1234567890123456), false);
  // Would pass a bare pattern check, which turns its input into text.
  assert.equal(isAlbumId([ID]), false);
});

test('keys match the stored formats', () => {
  assert.equal(accessKey(ID), `access/${ID}.json`);
  assert.equal(albumJsonKey(ID), `p/${ID}/album.json`);
  assert.equal(thumbKey(ID, 'a.jpg'), `p/${ID}/view/thumb/a.jpg`);
  assert.equal(webViewKey(ID, 'a.jpg'), `p/${ID}/view/web/a.jpg`);
  assert.equal(fullKey(ID, 'a.jpg'), `p/${ID}/full/a.jpg`);
  assert.equal(
    zipKey(ID, '0123456789abcdef0123456789abcdef', 'smith-family'),
    `p/${ID}/full/0123456789abcdef/smith-family.zip`,
  );
});

const PHOTOS = [
  { filename: 'b.jpg', fullTag: '"2"', camera: 'X' },
  { filename: 'a.jpg', fullTag: '"1"' },
  { filename: 'C.jpg', fullTag: '"3"' },
];

test('the fingerprint is the sha256 of the sorted filename and tag pairs', () => {
  const pairs = '[["C.jpg","\\"3\\""],["a.jpg","\\"1\\""],["b.jpg","\\"2\\""]]';

  assert.equal(zipFingerprint(PHOTOS), createHash('sha256').update(pairs).digest('hex'));
});

test('the fingerprint ignores photo order and leaves the list alone', () => {
  const reversed = PHOTOS.toReversed();

  assert.equal(zipFingerprint(reversed), zipFingerprint(PHOTOS));
  assert.deepEqual(reversed, PHOTOS.toReversed());
});

test('the fingerprint changes with a filename or a tag', () => {
  const [first, ...rest] = PHOTOS;

  assert.notEqual(zipFingerprint([{ ...first, filename: 'd.jpg' }, ...rest]), zipFingerprint(PHOTOS));
  assert.notEqual(zipFingerprint([{ ...first, fullTag: '"9"' }, ...rest]), zipFingerprint(PHOTOS));
});

test('there is no fingerprint without photos or while an original is missing', () => {
  assert.equal(zipFingerprint([]), null);
  assert.equal(zipFingerprint([...PHOTOS, { filename: 'd.jpg', fullTag: null }]), null);
});
