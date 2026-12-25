import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extname } from 'path';
import { extensionOf, skippedText, SUPPORTED_EXTENSIONS, typeRefusal } from './photoTypes.js';

test('extensionOf agrees with path.extname, which a browser lacks', () => {
  for (const path of ['a.jpg', '/x.y/a.JPG', '/x.y/a', '.jpg', 'dir/.jpg', 'a.', 'a.b.CR3', 'jpg', '', '..', '..jpg']) {
    assert.equal(extensionOf(path), extname(path).toLowerCase(), path);
  }
});

test('typeRefusal passes every supported type and explains the rest', () => {
  for (const extension of SUPPORTED_EXTENSIONS) assert.equal(typeRefusal(`a${extension.toUpperCase()}`), null);
  assert.equal(typeRefusal('a.CR3'), '"a.CR3" is not a supported photo. Use a JPEG, PNG, GIF, WebP or AVIF file.');
  assert.match(typeRefusal('a.HEIC'), /"a\.HEIC" is a HEIC photo.*JPEG/);
  assert.match(typeRefusal('jpg'), /not a supported photo/);
});

test('skippedText speaks for many files of one type', () => {
  assert.equal(skippedText('a.CR3', 212), '212 CR3 files were skipped. Use JPEG, PNG, GIF, WebP or AVIF files.');
  assert.match(skippedText('a.heic', 9), /^9 HEIC files were skipped\. They cannot be resized here/);
  assert.match(skippedText('README', 9), /^9 files with no type were skipped/);
});
