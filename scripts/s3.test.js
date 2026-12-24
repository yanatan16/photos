import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mv, rm } from './s3.js';

// Stands in for the real queue file, which tests must not touch.
const emptyQueue = { load: () => [] };

// Lists `keys` under whatever prefix is asked for and records every write.
const fakeBucket = (keys, { failOn, failDelete } = {}) => {
  const writes = [];
  return {
    writes,
    send: async (command) => {
      const { input } = command;
      const name = command.constructor.name;
      if (name === 'ListObjectsV2Command') {
        return { Contents: keys.filter(key => key.startsWith(input.Prefix)).map(Key => ({ Key })) };
      }
      const failing = name === 'DeleteObjectCommand' ? failDelete ?? failOn : failOn;
      if (input.Key === failing) throw new Error('socket hang up');
      writes.push({ name, ...input });
      return {};
    },
  };
};

const recorder = () => {
  const cleared = [];
  return { cleared, clear: async (keys) => { cleared.push(...keys); } };
};

// Returns what was printed as an error.
const quiet = (t) => {
  t.mock.method(console, 'log', () => {});
  const error = t.mock.method(console, 'error', () => {});
  t.mock.method(process.stdout, 'write', () => true);
  return () => error.mock.calls.map(call => call.arguments[0]).join('\n');
};

test('mv refuses a reserved destination before any request', async () => {
  const client = { send: async () => assert.fail('no request expected') };
  await assert.rejects(mv(client, 'bucket', ['old-album', 'client']), /reserved/);
});

test('mv URL-encodes the copy source and clears old and new keys', async (t) => {
  quiet(t);
  const client = fakeBucket(['a/.web/DSCF4036 1+2.jpg']);
  const { cleared, clear } = recorder();

  await mv(client, 'bucket', ['a', 'b'], clear, emptyQueue);

  assert.equal(client.writes[0].CopySource, 'bucket/a/.web/DSCF4036%201%2B2.jpg');
  assert.equal(client.writes[0].Key, 'b/.web/DSCF4036 1+2.jpg');
  assert.deepEqual(cleared, ['a/.web/DSCF4036 1+2.jpg', 'b/.web/DSCF4036 1+2.jpg']);
});

test('mv still clears what moved when a later object fails', async (t) => {
  quiet(t);
  const client = fakeBucket(['a/1.jpg', 'a/2.jpg'], { failOn: 'b/2.jpg' });
  const { cleared, clear } = recorder();

  await assert.rejects(mv(client, 'bucket', ['a', 'b'], clear, emptyQueue), /socket hang up/);

  assert.deepEqual(cleared, ['a/1.jpg', 'b/1.jpg']);
});

test('rm clears every removed key', async (t) => {
  quiet(t);
  const client = fakeBucket(['a/1.jpg', 'a/2.jpg']);
  const { cleared, clear } = recorder();

  await rm(client, 'bucket', ['a'], clear, emptyQueue);

  assert.deepEqual(cleared, ['a/1.jpg', 'a/2.jpg']);
});

const STALE_LIST = /live album list may be out of date[\s\S]*npm run publish/;

test('mv and rm say the live list may be out of date when they stop partway', async (t) => {
  const errors = quiet(t);
  const { clear } = recorder();
  const bucket = (options) => fakeBucket(['a/1.jpg', 'a/2.jpg'], options);

  await assert.rejects(mv(bucket({ failOn: 'b/2.jpg' }), 'bucket', ['a', 'b'], clear, emptyQueue));
  assert.match(errors(), STALE_LIST);

  console.error.mock.resetCalls();
  await assert.rejects(rm(bucket({ failOn: 'a/2.jpg' }), 'bucket', ['a'], clear, emptyQueue));
  assert.match(errors(), STALE_LIST);
});

test('a photo copied but not removed counts as partway', async (t) => {
  const errors = quiet(t);
  const { cleared, clear } = recorder();
  const client = fakeBucket(['a/1.jpg'], { failDelete: 'a/1.jpg' });

  await assert.rejects(mv(client, 'bucket', ['a', 'b'], clear, emptyQueue));

  assert.match(errors(), STALE_LIST);
  assert.deepEqual(cleared, ['a/1.jpg', 'b/1.jpg']);
});

test('says nothing about the live list when nothing changed', async (t) => {
  const errors = quiet(t);
  const { clear } = recorder();

  await assert.rejects(mv(fakeBucket(['a/1.jpg'], { failOn: 'b/1.jpg' }), 'bucket', ['a', 'b'], clear, emptyQueue));
  await assert.rejects(rm(fakeBucket(['a/1.jpg'], { failOn: 'a/1.jpg' }), 'bucket', ['a'], clear, emptyQueue));

  assert.equal(errors(), '');
});

// The bucket has changed by then, so the command must go on to publish.
test('a damaged queue is reported without failing a finished mv or rm', async (t) => {
  quiet(t);
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  const warn = t.mock.method(console, 'warn', () => {});
  const { clear } = recorder();
  const queue = { load: () => { throw new Error('/x/.pending-originals.json is damaged'); } };

  await mv(fakeBucket(['a/1.jpg']), 'bucket', ['a', 'b'], clear, queue);
  await rm(fakeBucket(['a/1.jpg']), 'bucket', ['a'], clear, queue);

  assert.equal(warn.mock.calls.length, 2);
  assert.match(warn.mock.calls[0].arguments[0], /pending-originals\.json is damaged/);
  assert.equal(process.exitCode, 1);
});
