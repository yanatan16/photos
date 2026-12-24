import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replacedKeys, reportPending } from './upload-originals.js';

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

test('a damaged queue does not hide the failed uploads', (t) => {
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});

  reportPending({
    failures: [{ item: { key: 'a/two.jpg' }, error: new Error('socket hang up') }],
    queue: { load: () => { throw new Error('the queue is damaged'); } },
  });

  assert.equal(process.exitCode, 1);
  const printed = error.mock.calls.map(call => call.arguments[0]).join('\n');
  assert.match(printed, /a\/two\.jpg: socket hang up[\s\S]*the queue is damaged/);
  process.exitCode = before;
});
