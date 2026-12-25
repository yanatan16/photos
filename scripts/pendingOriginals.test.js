import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import {
  addPending, removePending, parsePending, pendingEntriesUnder, createPendingQueue,
} from './pendingOriginals.js';
import { tempDir } from './testing/tempDir.js';

const entry = (name) => ({ localPath: `/photos/${name}`, key: `album/${name}` });

// ── pure operations ───────────────────────────────────────────────────────────

test('addPending appends an entry', () => {
  assert.deepEqual(addPending([], entry('a.jpg')), [entry('a.jpg')]);
  assert.deepEqual(addPending([entry('a.jpg')], entry('b.jpg')), [entry('a.jpg'), entry('b.jpg')]);
});

test('addPending replaces rather than duplicates a repeated key', () => {
  const moved = { localPath: '/elsewhere/a.jpg', key: 'album/a.jpg' };
  assert.deepEqual(addPending([entry('a.jpg')], moved), [moved]);
});

test('removePending drops one entry and keeps the order of the rest', () => {
  const entries = [entry('a.jpg'), entry('b.jpg'), entry('c.jpg')];
  assert.deepEqual(removePending(entries, 'album/b.jpg'), [entry('a.jpg'), entry('c.jpg')]);
});

test('removePending is a no-op for an unknown key', () => {
  assert.deepEqual(removePending([entry('a.jpg')], 'album/zz.jpg'), [entry('a.jpg')]);
});

test('pendingEntriesUnder matches an exact single-file key', () => {
  const entries = [entry('a.jpg'), entry('b.jpg')];
  assert.deepEqual(pendingEntriesUnder(entries, 'album/a.jpg'), [entry('a.jpg')]);
});

test('pendingEntriesUnder matches entries beneath an album prefix', () => {
  const entries = [entry('a.jpg'), entry('b.jpg'), { localPath: '/photos/c.jpg', key: 'other/c.jpg' }];
  assert.deepEqual(pendingEntriesUnder(entries, 'album'), [entry('a.jpg'), entry('b.jpg')]);
});

test('pendingEntriesUnder does not match a prefix that merely shares characters', () => {
  const entries = [{ localPath: '/photos/x.jpg', key: 'album-2/x.jpg' }];
  assert.deepEqual(pendingEntriesUnder(entries, 'album'), []);
});

test('pendingEntriesUnder returns an empty array when nothing matches', () => {
  assert.deepEqual(pendingEntriesUnder([entry('a.jpg')], 'other'), []);
});

test('parsePending returns an array, and throws for anything else', () => {
  assert.deepEqual(parsePending('[{"localPath":"/photos/a.jpg","key":"album/a.jpg"}]'), [entry('a.jpg')]);
  for (const text of ['', 'not json', '{"not":"an array"}']) assert.throws(() => parsePending(text));
});

// ── queue ─────────────────────────────────────────────────────────────────────

const queueFile = (t, initial) => {
  const path = join(tempDir(t), '.pending-originals.json');
  if (initial !== undefined) writeFileSync(path, initial);
  return path;
};
const stored = (path) => JSON.parse(readFileSync(path, 'utf8'));

test('a missing file is an empty queue', (t) => {
  assert.deepEqual(createPendingQueue({ path: queueFile(t) }).load(), []);
});

test('createPendingQueue persists an added entry', async (t) => {
  const path = queueFile(t);
  const queue = createPendingQueue({ path });

  await queue.add(entry('a.jpg'));

  assert.deepEqual(stored(path), [entry('a.jpg')]);
  assert.deepEqual(queue.load(), [entry('a.jpg')]);
});

test('createPendingQueue serializes concurrent adds without dropping any', async (t) => {
  const path = queueFile(t);
  const queue = createPendingQueue({ path });

  await Promise.all(['a.jpg', 'b.jpg', 'c.jpg'].map(name => queue.add(entry(name))));

  assert.deepEqual(stored(path).map(pending => pending.key).sort(), ['album/a.jpg', 'album/b.jpg', 'album/c.jpg']);
});

test('two queue instances on one path keep both entries', async (t) => {
  const path = queueFile(t);

  await Promise.all([
    createPendingQueue({ path }).add(entry('a.jpg')),
    createPendingQueue({ path }).add(entry('b.jpg')),
  ]);

  assert.deepEqual(stored(path).map(pending => pending.key).sort(), ['album/a.jpg', 'album/b.jpg']);
});

test('createPendingQueue removes an entry', async (t) => {
  const path = queueFile(t, JSON.stringify([entry('a.jpg'), entry('b.jpg')]));

  await createPendingQueue({ path }).remove('album/a.jpg');

  assert.deepEqual(stored(path), [entry('b.jpg')]);
});

test('removeEntry removes the entry it was given', async (t) => {
  const path = queueFile(t, JSON.stringify([entry('a.jpg'), entry('b.jpg')]));

  await createPendingQueue({ path }).removeEntry(entry('a.jpg'));

  assert.deepEqual(stored(path), [entry('b.jpg')]);
});

test('removeEntry keeps an entry whose localPath differs', async (t) => {
  const newer = { localPath: '/elsewhere/a.jpg', key: 'album/a.jpg' };
  const path = queueFile(t, JSON.stringify([newer]));

  await createPendingQueue({ path }).removeEntry(entry('a.jpg'));

  assert.deepEqual(stored(path), [newer]);
});

test('update applies a change and returns the result', async (t) => {
  const path = queueFile(t, JSON.stringify([entry('a.jpg')]));

  const next = await createPendingQueue({ path }).update(entries => [...entries, entry('b.jpg')]);

  assert.deepEqual(next, [entry('a.jpg'), entry('b.jpg')]);
  assert.deepEqual(stored(path), next);
});

test('load throws on a damaged file and names it', (t) => {
  const path = queueFile(t, '}{ broken');

  assert.throws(() => createPendingQueue({ path }).load(), (error) => error.message.includes(path));
});

test('add on a damaged file leaves its bytes unchanged', async (t) => {
  const path = queueFile(t, '}{ broken');

  await assert.rejects(createPendingQueue({ path }).add(entry('a.jpg')), (error) => error.message.includes(path));

  assert.equal(readFileSync(path, 'utf8'), '}{ broken');
});

test('createPendingQueue recovers after a write failure instead of poisoning later calls', async (t) => {
  const path = queueFile(t);
  // A folder where the temporary file goes makes the write fail.
  const blocker = `${path}.${process.pid}.tmp`;
  mkdirSync(blocker);
  const queue = createPendingQueue({ path });

  await assert.rejects(queue.add(entry('a.jpg')), /EISDIR/);
  rmSync(blocker, { recursive: true });
  await queue.add(entry('b.jpg'));

  assert.deepEqual(stored(path), [entry('b.jpg')]);
});

const fail = () => { throw new Error('ENOSPC'); };
const halfWrite = (file) => { writeFileSync(file, '[{'); fail(); };

for (const [step, broken] of [['write', { write: halfWrite }], ['rename', { rename: fail }]]) {
  test(`a failed ${step} leaves no temporary file and keeps the queue`, async (t) => {
    const path = queueFile(t, JSON.stringify([entry('a.jpg')]));

    await assert.rejects(createPendingQueue({ path, ...broken }).add(entry('b.jpg')), /ENOSPC/);

    assert.deepEqual(readdirSync(dirname(path)), ['.pending-originals.json']);
    assert.deepEqual(stored(path), [entry('a.jpg')]);
  });
}

// ── a project folder that moves ───────────────────────────────────────────────

test('a file inside the project is stored relative to it, and still found after the project moves', async (t) => {
  const parent = tempDir(t);
  const before = join(parent, 'before');
  const after = join(parent, 'after');
  mkdirSync(before);
  const queueIn = (root) => createPendingQueue({ path: join(root, 'queue.json') });
  await queueIn(before).add({ localPath: join(before, 'staged', 'a.jpg'), key: 'album/a.jpg' });
  await queueIn(before).add(entry('b.jpg'));

  assert.deepEqual(queueIn(before).load()[0].localPath, join(before, 'staged', 'a.jpg'));
  renameSync(before, after);

  const queue = queueIn(after);
  assert.deepEqual(stored(join(after, 'queue.json')).map(({ localPath }) => localPath), [join('staged', 'a.jpg'), entry('b.jpg').localPath]);
  const [moved] = queue.load();
  assert.equal(moved.localPath, join(after, 'staged', 'a.jpg'));
  assert.deepEqual(await queue.removeEntry(moved), [entry('b.jpg')]);
});

test('an entry stored with its whole path still works, also inside the project', async (t) => {
  const path = queueFile(t);
  const inside = { localPath: join(dirname(path), 'staged', 'a.jpg'), key: 'album/a.jpg' };
  const outside = { localPath: `${dirname(path)}-2/a.jpg`, key: 'album/b.jpg' };
  writeFileSync(path, JSON.stringify([inside, outside]));
  const queue = createPendingQueue({ path });

  assert.deepEqual(queue.load(), [inside, outside]);
  assert.deepEqual(await queue.removeEntry(inside), [outside]);
  assert.deepEqual(stored(path), [outside]);
});

test('the folder that paths are relative to can be given', async (t) => {
  const root = tempDir(t);
  const path = queueFile(t);

  await createPendingQueue({ path, root }).add({ localPath: join(root, 'a.jpg'), key: 'album/a.jpg' });

  assert.equal(stored(path)[0].localPath, 'a.jpg');
});
