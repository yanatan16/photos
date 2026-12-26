import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDateRange } from './dateRange.js';

// Intl puts thin spaces around the dash, and which kind varies by ICU version.
const range = (first, last) => formatDateRange(first, last)?.replace(/\s+/g, ' ');

test('shows one date when every photo was taken on the same day', () => {
  assert.equal(range('2026-09-12T14:00:00.000Z', '2026-09-12T20:00:00.000Z'), 'September 12, 2026');
});

test('shortens a range within a month or a year', () => {
  assert.equal(range('2026-07-09T21:00:00.000Z', '2026-07-12T01:00:00.000Z'), 'July 9 – 11, 2026');
  assert.equal(range('2026-06-06T14:00:00.000Z', '2026-08-31T01:00:00.000Z'), 'June 6 – August 30, 2026');
});

test('shows both years when a range crosses new year', () => {
  assert.equal(
    range('2025-12-30T18:00:00.000Z', '2026-01-02T18:00:00.000Z'),
    'December 30, 2025 – January 2, 2026'
  );
});

test('keeps a Mountain Time evening on one day, though it crosses midnight UTC', () => {
  assert.equal(range('2025-05-20T22:59:59.000Z', '2025-05-21T00:26:37.000Z'), 'May 20, 2025');
});

test('copes with missing dates', () => {
  assert.equal(range('2026-09-12T14:00:00.000Z', undefined), 'September 12, 2026');
  assert.equal(range(null, null), undefined);
});
