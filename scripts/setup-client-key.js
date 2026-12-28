import './env.js';
import { ensureClientKey, KEY_PARAMETER, PUBLIC_KEY_PATH } from './clientKey.js';
import { createSsmClient } from './s3client.js';

try {
  const { created } = await ensureClientKey({ client: createSsmClient(), publicKeyPath: PUBLIC_KEY_PATH });
  console.log(created
    ? `Created the signing key in ${KEY_PARAMETER}.`
    : `The signing key was already in ${KEY_PARAMETER}.`);
  console.log(`Wrote ${PUBLIC_KEY_PATH}. Commit this file.`);
} catch (error) {
  console.error(`Failed: ${error.message}\nIt is safe to run this again.`);
  process.exitCode = 1;
}
