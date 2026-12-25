import { once } from 'events';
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

const reportSignIn = async (checkSignIn, log) => {
  try {
    await checkSignIn();
  } catch (error) {
    const { message, command } = toAdminError(error);
    log(command ? `${message}\n  ${command}` : message);
  }
};

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

// Resolves to the server once it is open. If it cannot be opened, throws with
// nothing left running. `openPage(address)` shows the page.
export const startAdmin = async ({
  service, port, pageDir, buildPage: buildInto = buildPage, checkSignIn, openPage, handleOther,
  log = console.log, program = process,
}) => {
  // First, so that a second admin stops before it replaces the open one's page.
  await service.start().catch((error) => { throw describe(error, port); });

  let server;
  let isClosing = false;

  // Does not wait for uploads: what they have left is on disk.
  const close = async () => {
    // Ctrl-C reaches the program twice under npm, once from the terminal and
    // once from npm.
    if (isClosing) return;
    isClosing = true;
    server?.close();
    try {
      const { jobs } = await service.status();
      if (jobs.some(({ state }) => state === 'running')) {
        log('\nAn upload was still running. You can resume it the next time you open the admin.');
      }
    } catch {
      // Only the message above depends on it.
    }
    await service.stop().catch(error => log(error.message));
    program.exit(0);
  };
  for (const signal of SIGNALS) program.on(signal, close);

  try {
    await buildInto(pageDir);
    server = createAdminServer({ service, pageDir, port, handleOther });
    await once(server, 'listening');
  } catch (error) {
    await service.stop();
    throw describe(error, port);
  }

  if (checkSignIn) await reportSignIn(checkSignIn, log);
  const address = addressOf(server.address().port);
  log(`Photos admin: ${address}\nPress Ctrl-C to close it.`);
  // The address is in the terminal too, so this need not work.
  await openPage?.(address).catch(error => log(`The browser could not be opened: ${error.message}`));
  return server;
};
