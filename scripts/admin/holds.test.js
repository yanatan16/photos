import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHolds, shareLock } from './holds.js';

test('each refusal says what is under way', () => {
  const messageFor = (kind) => {
    const { hold } = createHolds();
    hold({ kind, albums: ['fall'], keys: ['fall/a.jpg'] });
    let message;
    assert.throws(() => hold({ kind: 'album', albums: ['fall'] }), (error) => {
      message = error.message;
      return error.code === 'busy' && error.status === 409;
    });
    return message;
  };

  assert.match(messageFor('album'), /renamed or deleted/);
  assert.match(messageFor('job'), /being uploaded/);
  assert.match(messageFor('stage'), /still being copied in/);
  assert.match(messageFor('edit'), /already being changed/);
});

// Counts who holds the lock beneath, and refuses a second.
const fakeLock = () => {
  const state = { held: 0 };
  return {
    state,
    lock: async () => {
      if (state.held > 0) throw Object.assign(new Error('held'), { code: 'ELOCKED' });
      state.held += 1;
      return () => { state.held -= 1; };
    },
  };
};

test('a shared lock is taken once and freed by the last to let go', async () => {
  const { state, lock } = fakeLock();
  const shared = shareLock(lock);

  const [first, second] = await Promise.all([shared(), shared()]);
  assert.equal(state.held, 1);
  first();
  first();
  assert.equal(state.held, 1);
  const third = await shared();
  second();
  assert.equal(state.held, 1);
  third();
  assert.equal(state.held, 0);

  (await shared())();
  assert.equal(state.held, 0);
});

test('a shared lock that is refused can be asked for again', async () => {
  const { state, lock } = fakeLock();
  const shared = shareLock(lock);
  state.held = 1;

  const refusals = await Promise.allSettled([shared(), shared()]);
  assert.deepEqual(refusals.map(({ reason }) => reason.code), ['ELOCKED', 'ELOCKED']);

  state.held = 0;
  const release = await shared();
  assert.equal(state.held, 1);
  release();
  assert.equal(state.held, 0);
});
