import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'crypto';
import { writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';

// The key that signs the cookies for private albums. The private half is only
// ever in SSM; the public half is committed, for CDK to give to CloudFront.
export const KEY_PARAMETER = '/photos/client-signing-key';
export const PUBLIC_KEY_PATH = fileURLToPath(new URL('../infra/client-signing-key.pub.pem', import.meta.url));

// Null when there is none. Any other failure is thrown, not read as "no key".
const readKey = async (client) => {
  try {
    const { Parameter } = await client.send(
      new GetParameterCommand({ Name: KEY_PARAMETER, WithDecryption: true }),
    );
    return Parameter.Value;
  } catch (error) {
    if (error.name === 'ParameterNotFound') return null;
    throw error;
  }
};

// Returns the key that ends up stored, which is another run's if it got there first.
const createKey = async (client) => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  try {
    await client.send(new PutParameterCommand({
      Name: KEY_PARAMETER,
      Value: privateKey,
      Type: 'SecureString',
      Overwrite: false,
    }));
    return { key: privateKey, created: true };
  } catch (error) {
    if (error.name === 'ParameterAlreadyExists') return { key: await readKey(client), created: false };
    // Only the name: SSM can quote the value it rejected, which is the key.
    throw new Error(`Could not store the signing key in ${KEY_PARAMETER} (${error.name})`);
  }
};

export const ensureClientKey = async ({ client, publicKeyPath }) => {
  const stored = await readKey(client);
  const { key, created } = stored ? { key: stored, created: false } : await createKey(client);

  // Written only once the private half is safely stored.
  writeFileSync(publicKeyPath, createPublicKey(createPrivateKey(key)).export({ type: 'spki', format: 'pem' }));
  return { created };
};
