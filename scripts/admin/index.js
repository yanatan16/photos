import '../env.js';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { checkSignIn } from '../s3client.js';
import { createService, liveDependencies } from './service.js';
import { startAdmin } from './startup.js';

// `npm run admin`: the admin of the live site, on this laptop only.

const PORT = 5180;
const PAGE_DIR = fileURLToPath(new URL('../../.admin-dist', import.meta.url));

// async, so that a missing setting is reported below like any other failure.
const run = async () => startAdmin({
  service: createService(liveDependencies()),
  port: PORT,
  pageDir: PAGE_DIR,
  checkSignIn,
  openPage: (address) => promisify(execFile)('open', [address]),
});

run().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});
