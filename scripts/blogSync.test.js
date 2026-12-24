import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncBlog, describeGhFailure } from './blogSync.js';

const ghError = (properties) => Object.assign(new Error('gh failed'), properties);

test('syncBlog dispatches the sync workflow in the blog repo', async () => {
  const calls = [];

  await syncBlog({ run: async (command, args) => { calls.push({ command, args }); } });

  assert.deepEqual(calls, [{
    command: 'gh',
    args: ['workflow', 'run', 'sync-photos.yml', '-R', 'yanatan16/yanatan16.github.io'],
  }]);
});

test('syncBlog explains a failed dispatch', async () => {
  const run = async () => { throw ghError({ stderr: 'not logged into any GitHub hosts' }); };

  await assert.rejects(syncBlog({ run }), /gh auth login/);
});

// ── describeGhFailure ─────────────────────────────────────────────────────────


test('describeGhFailure explains a missing gh CLI', () => {
  const message = describeGhFailure(ghError({ code: 'ENOENT' }));

  assert.match(message, /gh/);
  assert.match(message, /brew install gh/);
});

test('describeGhFailure explains an unauthenticated gh', () => {
  const message = describeGhFailure(ghError({ stderr: 'not logged into any GitHub hosts' }));

  assert.match(message, /gh auth login/);
});

test('describeGhFailure passes through an unrecognised stderr', () => {
  const message = describeGhFailure(ghError({ stderr: 'HTTP 500: upstream exploded\n' }));

  assert.match(message, /HTTP 500: upstream exploded/);
});

test('describeGhFailure falls back to the error message when stderr is empty', () => {
  assert.match(describeGhFailure(ghError({})), /gh failed/);
});
