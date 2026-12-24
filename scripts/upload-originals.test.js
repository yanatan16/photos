import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportPending } from './upload-originals.js';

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
