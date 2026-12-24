import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidationPaths, clearCdn, invalidateCdn, warnCdnNotCleared } from './cdn.js';

const recordingClient = () => {
  const inputs = [];
  return { inputs, send: async (command) => { inputs.push(command.input); } };
};

const manyKeys = (album, count) =>
  Array.from({ length: count }, (_, i) => `${album}/${i}.jpg`);

test('invalidationPaths encodes spaces', () => {
  assert.deepEqual(invalidationPaths(['a/.web/DSCF4036 1.jpg']), ['/a/.web/DSCF4036%201.jpg']);
});

test('invalidationPaths lists each path once', () => {
  assert.deepEqual(invalidationPaths(['a/x.jpg', 'a/x.jpg']), ['/a/x.jpg']);
});

test('invalidationPaths keeps 10 paths in an album exact', () => {
  assert.deepEqual(invalidationPaths(manyKeys('a', 10)), manyKeys('/a', 10));
});

test('invalidationPaths collapses an album with 11 paths to one wildcard', () => {
  assert.deepEqual(invalidationPaths(manyKeys('a b', 11)), ['/a%20b/*']);
});

// The limit is on distinct paths, so repeats do not push an album over it.
test('invalidationPaths counts each path in an album once', () => {
  assert.equal(invalidationPaths([...manyKeys('a', 10), ...manyKeys('a', 10)]).length, 10);
});

test('invalidationPaths decides album by album', () => {
  assert.deepEqual(
    invalidationPaths([...manyKeys('big', 8), 'small/x.jpg', ...manyKeys('big/.web', 8)]),
    ['/big/*', '/small/x.jpg'],
  );
});

test('invalidationPaths keeps keys with no folder exact', () => {
  const rootKeys = Array.from({ length: 11 }, (_, i) => `${i}.json`);
  assert.deepEqual(invalidationPaths(rootKeys), rootKeys.map(key => `/${key}`));
});

test('clearCdn invalidates the paths on the distribution', async () => {
  const client = recordingClient();
  await clearCdn(['a/x 1.jpg'], { client, distributionId: 'DIST' });

  const [{ DistributionId, InvalidationBatch }] = client.inputs;
  assert.equal(DistributionId, 'DIST');
  assert.deepEqual(InvalidationBatch.Paths, { Quantity: 1, Items: ['/a/x%201.jpg'] });
  assert.ok(InvalidationBatch.CallerReference);
});

test('clearCdn does nothing for no keys', async () => {
  const client = recordingClient();
  await clearCdn([], { client, distributionId: 'DIST' });
  assert.equal(client.inputs.length, 0);
});

// The change in S3 is already done, so the failure is reported, not thrown.
const failureOf = async (t, options) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const before = process.exitCode;
  try {
    await clearCdn(['a/x.jpg'], options);
    assert.equal(process.exitCode, 1);
    return warn.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  } finally {
    process.exitCode = before;
  }
};

test('clearCdn warns and sets the exit code when CloudFront fails', async (t) => {
  const client = { send: async () => { throw new Error('Throttling'); } };
  assert.match(await failureOf(t, { client, distributionId: 'DIST' }), /Throttling/);
});

test('clearCdn warns when DISTRIBUTION_ID is unset', async (t) => {
  const client = recordingClient();
  assert.match(await failureOf(t, { client, distributionId: '' }), /DISTRIBUTION_ID/);
  assert.equal(client.inputs.length, 0);
});

// For callers that may not print or mark the process.
test('invalidateCdn throws, and the warning can be printed later', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  const client = { send: async () => { throw new Error('Throttling'); } };

  const error = await invalidateCdn(['a/x 1.jpg'], { client, distributionId: 'DIST' }).then(
    () => assert.fail('resolved'),
    (thrown) => thrown,
  );
  assert.equal(error.message, 'Throttling');
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(process.exitCode, before);

  warnCdnNotCleared(error);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]), [
    '\nWarning: the CDN cache was not cleared: Throttling',
    'Old copies may be served until they expire. Paths:\n  /a/x%201.jpg',
  ]);
  assert.equal(process.exitCode, 1);
  process.exitCode = before;
});

test('invalidateCdn throws when DISTRIBUTION_ID is unset', async () => {
  await assert.rejects(
    invalidateCdn(['a/x.jpg'], { client: recordingClient(), distributionId: '' }),
    /DISTRIBUTION_ID/,
  );
});
