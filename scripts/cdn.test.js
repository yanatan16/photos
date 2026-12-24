import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidationPaths, clearCdn } from './cdn.js';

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

test('invalidationPaths keeps 1,000 paths as they are', () => {
  assert.equal(invalidationPaths(manyKeys('a', 1000)).length, 1000);
});

test('invalidationPaths sends one wildcard per album above 1,000 paths', () => {
  assert.deepEqual(
    invalidationPaths([...manyKeys('a b', 600), ...manyKeys('c', 401)]),
    ['/a%20b/*', '/c/*'],
  );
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
