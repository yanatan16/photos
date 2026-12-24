import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createExclusive, createFileLock } from './fileLock.js';
import { tempDir } from './testing/tempDir.js';

const lockFile = (t) => join(tempDir(t), '.test.lock');

const age = (path, seconds) => {
  const then = new Date(Date.now() - seconds * 1000);
  utimesSync(path, then, then);
};

test('the lock file holds the process ID and is removed on release', async (t) => {
  const path = lockFile(t);
  const release = await createFileLock({ path })();

  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
  release();
  assert.equal(existsSync(path), false);
});

test('the lock waits for a live holder, then gives up', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '4242');
  const lock = createFileLock({ path, timeoutMs: 20, pollMs: 5, isAlive: () => true });

  await assert.rejects(lock(), /4242/);
  assert.equal(readFileSync(path, 'utf8'), '4242');
});

test('the lock is acquired once a live holder lets go', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '4242');
  setTimeout(() => rmSync(path), 15);

  await createFileLock({ path, pollMs: 5, isAlive: () => true })();

  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
});

test('the lock is taken over from a process that is no longer running', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '4242');

  await createFileLock({ path, timeoutMs: 20, isAlive: () => false })();

  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
  assert.equal(existsSync(`${path}.takeover`), false);
});

// Another process takes the dead lock over between this one's look and its removal.
test('a lock taken over by someone else in the meantime is not removed', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '4242');
  const isAlive = (pid) => {
    if (pid !== 4242) return true;
    writeFileSync(path, '5555');
    return false;
  };

  await assert.rejects(createFileLock({ path, timeoutMs: 20, pollMs: 5, isAlive })(), /5555/);

  assert.equal(readFileSync(path, 'utf8'), '5555');
});

test('a dead lock is left alone while another process is taking it over', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '4242');
  writeFileSync(`${path}.takeover`, '5555');
  const lock = createFileLock({ path, timeoutMs: 20, pollMs: 5, isAlive: () => false });

  await assert.rejects(lock(), /\.takeover/);

  assert.equal(readFileSync(path, 'utf8'), '4242');
});

test('an unreadable lock file older than 10 seconds is taken over', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '');
  age(path, 11);

  await createFileLock({ path, timeoutMs: 20 })();

  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
});

test('a fresh empty lock file is waited on', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '');

  await assert.rejects(createFileLock({ path, timeoutMs: 20, pollMs: 5 })(), /delete/);
  await assert.rejects(createFileLock({ path, timeoutMs: 20, pollMs: 5 })(), { code: 'ELOCKED' });

  assert.equal(readFileSync(path, 'utf8'), '');
});

test('createExclusive runs overlapping callers one at a time', async (t) => {
  const exclusive = createExclusive(createFileLock({ path: lockFile(t), pollMs: 5 }));
  const order = [];
  const task = (name) => exclusive(async () => {
    order.push(`${name} in`);
    await new Promise(resolve => setTimeout(resolve, 5));
    order.push(`${name} out`);
    return name;
  });

  assert.deepEqual(await Promise.all([task('a'), task('b')]), ['a', 'b']);
  assert.deepEqual(order, ['a in', 'a out', 'b in', 'b out']);
});

test('createExclusive releases after a throw', async (t) => {
  const path = lockFile(t);
  const exclusive = createExclusive(createFileLock({ path }));

  await assert.rejects(exclusive(async () => { throw new Error('boom'); }), /boom/);

  assert.equal(existsSync(path), false);
  assert.equal(await exclusive(async () => 'next'), 'next');
});

// A full disk: the file gets created, then writing the ID into it fails.
const fullDisk = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };

test('a lock whose ID cannot be written is not left behind', async (t) => {
  const path = lockFile(t);

  await assert.rejects(createFileLock({ path, write: fullDisk })(), /ENOSPC/);

  assert.equal(existsSync(path), false);
});

test('a takeover file whose ID cannot be written is not left behind', async (t) => {
  const path = lockFile(t);
  writeFileSync(path, '4242');
  const isAlive = () => false;

  await assert.rejects(createFileLock({ path, isAlive, write: fullDisk })(), /ENOSPC/);

  assert.equal(existsSync(`${path}.takeover`), false);
  // The next edit, with room on the disk again, gets the lock.
  await createFileLock({ path, isAlive, timeoutMs: 20 })();
  assert.equal(readFileSync(path, 'utf8'), String(process.pid));
});

test('with no timeout a held lock is refused without a wait, and a dead one still taken over', async (t) => {
  const path = join(tempDir(t), 'lock');
  const lock = createFileLock({ path, timeoutMs: 0, pollMs: 60_000 });

  const release = await lock();
  await assert.rejects(lock(), { code: 'ELOCKED' });
  release();

  writeFileSync(path, '4242');
  (await createFileLock({ path, timeoutMs: 0, pollMs: 60_000, isAlive: () => false })())();
  assert.equal(existsSync(path), false);
});
