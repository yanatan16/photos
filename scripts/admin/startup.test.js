import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'events';
import { createServer } from 'http';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { AdminError } from './errors.js';
import { startAdmin } from './startup.js';
import { tempDir } from '../testing/tempDir.js';

// Notes each step in order. `failing` is a step that throws.
const setUp = (t, { failing = {}, jobs = [], isUnpublished = false, port = 0, onBuild, checkSignIn, signInTimeoutMs } = {}) => {
  const pageDir = tempDir(t);
  const steps = [];
  const lines = [];
  const step = (name, result) => async () => {
    steps.push(name);
    if (failing[name]) throw failing[name];
    return result;
  };
  const program = Object.assign(new EventEmitter(), { exit: (code) => { program.emit('exited', code); } });

  const start = async () => {
    const server = await startAdmin({
      service: { start: step('start'), stop: step('stop'), status: step('status', { jobs }), mayBeUnpublished: async () => isUnpublished },
      port,
      pageDir,
      buildPage: async () => {
        await step('build')();
        await onBuild?.();
        writeFileSync(join(pageDir, 'index.html'), 'page');
      },
      checkSignIn: checkSignIn ?? step('check sign-in'),
      signInTimeoutMs,
      openPage: async (address) => {
        await step('open')();
        lines.push(`opened ${address}`);
      },
      log: (line) => { lines.push(line); },
      program,
    });
    t.after(() => server?.close());
    if (!server) return null;
    return { server, address: `http://127.0.0.1:${server.address().port}` };
  };
  return { steps, lines, program, start };
};

test('opens in order, and prints the address', async (t) => {
  const { steps, lines, start } = setUp(t);
  const { address } = await start();
  assert.deepEqual(steps, ['start', 'build', 'check sign-in', 'open']);
  assert.equal(lines.at(-1), `opened ${address}`);
  assert.ok(lines.at(-2).includes(address));
  assert.equal(await (await fetch(address)).text(), 'page');
});

test('says so when the admin is already open, with its address', async (t) => {
  const failing = { start: new AdminError('The admin is already open.\ndetails', { status: 409, code: 'already-open' }) };
  const { steps, start } = setUp(t, { failing, port: 5180 });
  await assert.rejects(start, /already open.*http:\/\/127\.0\.0\.1:5180.*details/s);
  // It was never started here, so the other one's lock is not touched.
  assert.deepEqual(steps, ['start']);
});

test('a failed build closes the service', async (t) => {
  const { steps, start } = setUp(t, { failing: { build: new Error('no such file') } });
  await assert.rejects(start, /no such file/);
  assert.deepEqual(steps, ['start', 'build', 'stop']);
});

test('a service that will not stop does not hide why the build failed', async (t) => {
  const { lines, start } = setUp(t, { failing: { build: new Error('no such file'), stop: new Error('lock trouble') } });
  await assert.rejects(start, /no such file/);
  assert.ok(lines.includes('lock trouble'));
});

test('a signal during the build frees the lock, ends the program and opens nothing', async (t) => {
  let finishBuild;
  const building = new Promise(resolve => { finishBuild = resolve; });
  const { steps, lines, program, start } = setUp(t, { onBuild: () => building });
  const starting = start();
  while (!steps.includes('build')) await delay(1);
  const exited = once(program, 'exited');
  program.emit('SIGINT');
  assert.deepEqual(await exited, [0]);
  assert.deepEqual(steps, ['start', 'build', 'status', 'stop']);

  // A real program is gone by now.
  finishBuild();
  assert.equal(await starting, null);
  assert.deepEqual(lines, []);
});

test('a port in use closes the service and says the admin may be open', async (t) => {
  const other = createServer().listen(0, '127.0.0.1');
  t.after(() => other.close());
  await once(other, 'listening');
  const { port } = other.address();
  const { steps, start } = setUp(t, { port });
  await assert.rejects(start, new RegExp(`Port ${port} is in use.*may already be open`, 's'));
  assert.deepEqual(steps, ['start', 'build', 'stop']);
});

test('an expired sign-in is reported and the admin opens anyway', async (t) => {
  const failing = { 'check sign-in': Object.assign(new Error('expired'), { name: 'CredentialsProviderError' }) };
  const { steps, lines, start } = setUp(t, { failing });
  await start();
  assert.equal(steps.at(-1), 'open');
  assert.ok(lines.some(line => line.includes('aws sso login --profile personal')));
});

test('a sign-in check that takes too long is left', async (t) => {
  const { lines, start } = setUp(t, { checkSignIn: () => new Promise(() => {}), signInTimeoutMs: 20 });
  const opened = await Promise.race([start(), delay(2000, 'still waiting')]);
  assert.ok(opened.address);
  assert.match(lines[0], /^Checking the AWS sign-in/);
  assert.match(lines[1], /timed out/);
  assert.ok(lines[2].includes(opened.address));
});

test('a browser that does not open is no reason to stop', async (t) => {
  const { steps, start } = setUp(t, { failing: { open: new Error('no browser') } });
  const { address } = await start();
  assert.equal((await fetch(address)).status, 200);
  assert.ok(!steps.includes('stop'));
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`${signal} stops the server, then the service, then the program`, async (t) => {
    const { steps, lines, program, start } = setUp(t);
    const { address } = await start();
    const exited = once(program, 'exited');
    // npm passes a Ctrl-C on, so it can arrive twice.
    program.emit(signal);
    program.emit(signal);
    assert.deepEqual(await exited, [0]);
    assert.equal(steps.filter(step => step === 'stop').length, 1);
    assert.ok(!lines.some(line => /upload|may not be live/i.test(line)));
    await assert.rejects(fetch(address));
  });
}

test('closing during an upload says that it can be resumed', async (t) => {
  const { lines, program, start } = setUp(t, { jobs: [{ state: 'done' }, { state: 'running' }] });
  await start();
  const exited = once(program, 'exited');
  program.emit('SIGINT');
  await exited;
  assert.ok(lines.some(line => /upload.*resume/i.test(line)));
});

test('closing before the last changes are live says so, even if the status cannot be read', async (t) => {
  const expected = 'Your last changes may not be live. Open the admin and choose Publish albums, or run `npm run publish`.';
  for (const failing of [{}, { status: new Error('damaged') }]) {
    const { lines, program, start } = setUp(t, { isUnpublished: true, failing });
    await start();
    const exited = once(program, 'exited');
    program.emit('SIGINT');
    await exited;
    assert.equal(lines.filter(line => line.trim() === expected).length, 1);
  }
});

test('a status that cannot be read does not keep the program open', async (t) => {
  const { steps, program, start } = setUp(t, { failing: { status: new Error('damaged'), stop: new Error('gone') } });
  await start();
  const exited = once(program, 'exited');
  program.emit('SIGTERM');
  assert.deepEqual(await exited, [0]);
  assert.equal(steps.at(-1), 'stop');
});
