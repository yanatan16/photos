import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { getSignedCookies } from '@aws-sdk/cloudfront-signer';
import { accessKey, isAlbumId } from '../../scripts/clientAlbumFormat.js';
import { verifyPassword } from '../../scripts/clientPassword.js';

const ACCESS_SECONDS = 7 * 24 * 60 * 60;
const MAX_PASSWORD_LENGTH = 200;

// Checked when there is no such album, so that the reply takes as long as it
// does for a wrong password.
const DUMMY_PASSWORD = {
  salt: Buffer.alloc(16).toString('base64'),
  hash: Buffer.alloc(32).toString('base64'),
};

const refusal = (statusCode, error) => ({
  statusCode,
  headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
  body: JSON.stringify({ error }),
});

const wrong = () => refusal(403, 'wrong');

// Null for anything that cannot be a real attempt.
const readAttempt = ({ body, isBase64Encoded }) => {
  try {
    const text = isBase64Encoded ? Buffer.from(body, 'base64').toString() : body;
    const { id, password } = JSON.parse(text);
    const valid = isAlbumId(id) && typeof password === 'string' && password.length <= MAX_PASSWORD_LENGTH;
    return valid ? { id, password } : null;
  } catch {
    return null;
  }
};

export const createUnlock = ({ loadAccess, loadPrivateKey, keyPairId, siteOrigin, now = Date.now }) => {
  let privateKey;

  const signCookies = (id, key) => {
    // A custom policy, because the simpler kind cannot cover a whole folder.
    const policy = JSON.stringify({
      Statement: [{
        Resource: `${siteOrigin}/p/${id}/*`,
        Condition: { DateLessThan: { 'AWS:EpochTime': Math.floor(now() / 1000) + ACCESS_SECONDS } },
      }],
    });
    const cookies = getSignedCookies({ keyPairId, privateKey: key, policy });

    // The path lets one browser hold several unlocked albums.
    return Object.entries(cookies).map(([name, value]) =>
      `${name}=${value}; Path=/p/${id}; Max-Age=${ACCESS_SECONDS}; Secure; HttpOnly; SameSite=Lax`);
  };

  return async (event) => {
    const attempt = readAttempt(event);
    if (!attempt) return wrong();

    try {
      const access = await loadAccess(attempt.id);
      const matches = await verifyPassword(attempt.password, access ? access.password : DUMMY_PASSWORD);
      if (!access || !matches) return wrong();

      const key = privateKey ?? await loadPrivateKey();
      const cookies = signCookies(attempt.id, key);
      // Kept only once it has signed, so that a bad stored value is asked for again.
      privateKey = key;
      return { statusCode: 204, headers: { 'cache-control': 'no-store' }, cookies };
    } catch (error) {
      // The name only: messages can carry the album id.
      console.error('Unlock failed:', error.name);
      return refusal(503, 'unavailable');
    }
  };
};

export const createLoaders = ({ s3, ssm, bucket, parameter }) => ({
  loadAccess: async (id) => {
    try {
      const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: accessKey(id) }));
      return JSON.parse(await Body.transformToString());
    } catch (error) {
      // Any other failure must not pass for a wrong password.
      if (error.name === 'NoSuchKey') return null;
      throw error;
    }
  },

  loadPrivateKey: async () => {
    const { Parameter } = await ssm.send(new GetParameterCommand({ Name: parameter, WithDecryption: true }));
    return Parameter.Value;
  },
});

let unlock;

export const handler = async (event) => {
  unlock ??= createUnlock({
    ...createLoaders({
      s3: new S3Client({}),
      ssm: new SSMClient({}),
      bucket: process.env.PRIVATE_BUCKET,
      parameter: process.env.SIGNING_KEY_PARAMETER,
    }),
    keyPairId: process.env.KEY_PAIR_ID,
    siteOrigin: process.env.SITE_ORIGIN,
  });
  return unlock(event);
};
