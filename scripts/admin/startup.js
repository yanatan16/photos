import { once } from 'events';
import { setTimeout as delay } from 'timers/promises';
import { fileURLToPath } from 'url';
import { build } from 'vite';
import { toAdminError } from './errors.js';
import { createAdminServer } from './http.js';

// Opening and closing the admin, for the real one and the demo.

const PAGE_CONFIG = fileURLToPath(new URL('../../admin/vite.config.js', import.meta.url));

export const buildPage = (outDir) => build({ configFile: PAGE_CONFIG, logLevel: 'warn', build: { outDir } });

const addressOf = (port) => `http://127.0.0.1:${port}`;

const describe = (error, port) => {
  if (error.code === 'already-open') {
    return new Error(`The admin is already open at ${addressOf(port)}\n${error.message}`, { cause: error });
  }
  if (error.code === 'EADDRINUSE') {
    return new Error(`Port ${port} is in use. The admin may already be open at ${addressOf(port)}`, { cause: error });
  }
  return error;
};

// Without a network the check can take minutes, and the admin opens either way.
const withinTime = async (work, ms) => {
  const timer = new AbortController();
  const timeout = delay(ms, null, { signal: timer.signal }).then(() => {
    throw new Error(`The check timed out after ${ms / 1000} seconds. This Mac may be offline.`);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    timeout.catch(() => {});
    timer.abort();
  }
};

const reportSignIn = async ({ checkSignIn, timeoutMs, log }) => {
  log('Checking the AWS sign-in…');
  try {
    await withinTime(checkSignIn(), timeoutMs);
  } catch (error) {
    const { message, command } = toAdminError(error);
    log(command ? `${message}\n  ${command}` : message);
  }
};

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

// Resolves to the server once it is open, or null if closed before that. If it
// cannot be opened, throws with nothing left running. `openPage(address)` shows
// the page.
export const startAdmin = async ({
  service, port, pageDir, buildPage: buildInto = buildPage, checkSignIn, openPage, handleOther,
  log = console.log, program = process, signInTimeoutMs = 10_000,
}) => {
  // First, so that a second admin stops before it replaces the open one's page.
  await service.start().catch((error) => { throw describe(error, port); });

  // Never throws, so that it cannot hide why the admin is closing.
  const stop = () => service.stop().catch(error => log(error.message));

  let server;
  let isClosing = false;

  // Does not wait for uploads: what they have left is on disk.
  const close = async () => {
    // Ctrl-C reaches the program twice under npm, once from the terminal and
    // once from npm.
    if (isClosing) return;
    isClosing = true;
    server?.close();
    if (await service.mayBeUnpublished().catch(() => false)) {
      log('\nYour last changes may not be live. Open the admin and choose Publish albums, or run `npm run publish`.');
    }
    try {
      const { jobs } = await service.status();
      if (jobs.some(({ state }) => state === 'running')) {
        log('\nAn upload was still running. You can resume it the next time you open the admin.');
      }
    } catch {
      // Only the message above depends on it.
    }
    await stop();
    program.exit(0);
  };
  for (const signal of SIGNALS) program.on(signal, close);

  try {
    await buildInto(pageDir);
    if (isClosing) return null;
    server = createAdminServer({ service, pageDir, port, handleOther });
    await once(server, 'listening');
  } catch (error) {
    await stop();
    throw describe(error, port);
  }

  if (checkSignIn) await reportSignIn({ checkSignIn, timeoutMs: signInTimeoutMs, log });
  const address = addressOf(server.address().port);
  log(`Photos admin: ${address}\nPress Ctrl-C to close it.`);
  // The address is in the terminal too, so this need not work.
  await openPage?.(address).catch(error => log(`The browser could not be opened: ${error.message}`));
  return server;
};
