import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replacedKeys } from './upload-originals.js';

test('replacedKeys picks the uploads that overwrote an object', () => {
  const present = new Set(['a/old.jpg', 'a/.web/new.jpg', 'b/old 1.jpg']);

  assert.deepEqual(
    replacedKeys(['a/old.jpg', 'a/new.jpg', 'b/old 1.jpg'], present),
    ['a/old.jpg', 'b/old 1.jpg'],
  );
});

// An existing object whose upload failed was not replaced, so it is not listed.
test('replacedKeys ignores existing objects that were not uploaded', () => {
  assert.deepEqual(replacedKeys([], new Set(['a/old.jpg'])), []);
});
