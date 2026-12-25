import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNewSlug, displayName, slugFromName } from './albumNames.js';

test('slugFromName keeps what an album folder may hold', () => {
  const slugs = {
    '2026 Hardrock 100': '2026-hardrock-100',
    "Brad's Birthday": "brad's-birthday",
    // What a Mac or a phone types for an apostrophe.
    'Brad’s Birthday': "brad's-birthday",
    'Café / Été': 'cafe-ete',
    '  A -- B ': 'a-b',
    '!!!': '',
  };
  for (const [name, slug] of Object.entries(slugs)) assert.equal(slugFromName(name), slug);
});

test('displayName splits off a leading year', () => {
  assert.deepEqual(displayName('2026-hardrock-100'), { name: 'Hardrock 100', year: '2026' });
  assert.deepEqual(displayName("brad's-birthday"), { name: "Brad's Birthday", year: null });
});

test('assertNewSlug refuses an empty, reserved or taken slug', () => {
  assert.throws(() => assertNewSlug(slugFromName('!!!'), []), /letter or number/);
  assert.throws(() => assertNewSlug(slugFromName('Client'), []), /reserved/);
  assert.throws(() => assertNewSlug('Client', []), /reserved/);
  assert.throws(() => assertNewSlug(slugFromName('SMITH family'), ['smith-family']), /already.*smith-family/);
  assert.throws(() => assertNewSlug('smith-family', ['Smith-Family']), /already.*Smith-Family/);
});

test('assertNewSlug allows a free slug', () => {
  assertNewSlug('fall-2', ['fall', 'smith-family']);
});
