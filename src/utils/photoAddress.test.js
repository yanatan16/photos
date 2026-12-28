import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressByIndex, addressByUrl } from './photoAddress.js';

const [a, b, c, added] = ['a', 'b', 'c', 'added'].map(name => ({ url: `/p/id/full/${name} 1.jpg` }));
const photos = [a, b, c];

test('by index, the address holds the position', () => {
  assert.equal(addressByIndex.write(photos, 1), '1');
  assert.equal(addressByIndex.read(photos, '1'), 1);
  assert.equal(addressByIndex.read(photos, null), null);
});

test('by url, an address leads back to its photo', () => {
  photos.forEach((_, index) => {
    assert.equal(addressByUrl.read(photos, addressByUrl.write(photos, index)), index);
  });
  assert.equal(addressByUrl.read(photos, null), null);
});

test('by url, the same photo is found after others are added or removed', () => {
  const address = addressByUrl.write(photos, 1);
  assert.equal(addressByUrl.read([added, a, b, c], address), 2);
  assert.equal(addressByUrl.read([b, c], address), 0);
});

test('by url, a photo that is gone is not open', () => {
  assert.equal(addressByUrl.read([a, c], addressByUrl.write(photos, 1)), null);
  assert.equal(addressByUrl.read([], addressByUrl.write(photos, 1)), null);
});
