import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { hashPassword } from '../../scripts/clientPassword.js';
import { createLoaders, createUnlock, handler } from './unlock.mjs';

const ID = 'Ab3_-xyz0123456789ABCD';
const OTHER_ID = 'Zz3_-xyz0123456789ABCD';
const PASSWORD = 'red-fox-lamp-sun';
const NOW = Date.parse('2027-01-02T03:04:05.678Z');
const WEEK_SECONDS = 604800;

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const ACCESS = {
  name: 'Smith Family',
  slug: 'smith-family',
  createdAt: '2027-01-01T00:00:00.000Z',
  password: await hashPassword(PASSWORD),
};

// API Gateway's payload format 2.0, cut down to what matters here.
const rawEvent = (body, isBase64Encoded = false) => ({
  version: '2.0',
  routeKey: 'POST /api/unlock',
  rawPath: '/api/unlock',
  headers: { 'content-type': 'application/json' },
  requestContext: { http: { method: 'POST', path: '/api/unlock' } },
  body,
  isBase64Encoded,
});

const event = (body) => rawEvent(JSON.stringify(body));

const setUp = (overrides = {}) => createUnlock({
  loadAccess: async (id) => (id === ID ? ACCESS : null),
  loadPrivateKey: async () => privateKey,
  keyPairId: 'KTESTKEYPAIR',
  siteOrigin: 'https://photos.joneisen.me',
  now: () => NOW,
  ...overrides,
});

const parseCookies = (cookies) => new Map(cookies.map((cookie) => {
  const [pair, ...attributes] = cookie.split('; ');
  const split = pair.indexOf('=');
  return [pair.slice(0, split), { value: pair.slice(split + 1), attributes }];
}));

const fromCloudFrontBase64 = (text) =>
  Buffer.from(text.replace(/[-_~]/g, (char) => ({ '-': '+', _: '=', '~': '/' })[char]), 'base64');

const WRONG = {
  statusCode: 403,
  headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
  body: '{"error":"wrong"}',
};

const UNAVAILABLE = { ...WRONG, statusCode: 503, body: '{"error":"unavailable"}' };

const captureErrors = (t) => {
  const log = t.mock.method(console, 'error', () => {});
  return () => log.mock.calls.map((call) => call.arguments);
};

// ── the right password ────────────────────────────────────────────────────────

test('a correct password sets the three cookies for that album only', async () => {
  const response = await setUp()(event({ id: ID, password: PASSWORD }));

  assert.equal(response.statusCode, 204);
  assert.deepEqual(response.headers, { 'cache-control': 'no-store' });
  assert.equal(response.body, undefined);
  assert.equal(response.cookies.length, 3);

  const cookies = parseCookies(response.cookies);
  assert.deepEqual(
    [...cookies.keys()].sort(),
    ['CloudFront-Key-Pair-Id', 'CloudFront-Policy', 'CloudFront-Signature'],
  );
  for (const { attributes } of cookies.values()) {
    assert.deepEqual(
      attributes.toSorted(),
      ['HttpOnly', `Max-Age=${WEEK_SECONDS}`, `Path=/p/${ID}`, 'SameSite=Lax', 'Secure'],
    );
  }
  assert.equal(cookies.get('CloudFront-Key-Pair-Id').value, 'KTESTKEYPAIR');
});

test('the signed policy covers only that album, for 7 days', async () => {
  const { cookies } = await setUp()(event({ id: ID, password: PASSWORD }));
  const values = parseCookies(cookies);
  const policy = fromCloudFrontBase64(values.get('CloudFront-Policy').value);
  const signature = fromCloudFrontBase64(values.get('CloudFront-Signature').value);

  assert.deepEqual(JSON.parse(policy), {
    Statement: [{
      Resource: `https://photos.joneisen.me/p/${ID}/*`,
      Condition: { DateLessThan: { 'AWS:EpochTime': Math.floor(NOW / 1000) + WEEK_SECONDS } },
    }],
  });
  assert.equal(crypto.createVerify('RSA-SHA1').update(policy).verify(publicKey, signature), true);
});

test('a password typed loosely works', async () => {
  const response = await setUp()(event({ id: ID, password: ' Red  Fox-Lamp Sun ' }));

  assert.equal(response.statusCode, 204);
});

test('a base64-encoded body is decoded', async () => {
  const body = Buffer.from(JSON.stringify({ id: ID, password: PASSWORD })).toString('base64');

  assert.equal((await setUp()(rawEvent(body, true))).statusCode, 204);
});

test('the private key is loaded once', async () => {
  const loadPrivateKey = mock.fn(async () => privateKey);
  const unlock = setUp({ loadPrivateKey });

  assert.equal((await unlock(event({ id: ID, password: PASSWORD }))).statusCode, 204);
  assert.equal((await unlock(event({ id: ID, password: PASSWORD }))).statusCode, 204);
  assert.equal(loadPrivateKey.mock.callCount(), 1);
});

// ── refusals ──────────────────────────────────────────────────────────────────

test('a wrong password, an unknown album and a malformed id get the same reply', async () => {
  const unlock = setUp();

  assert.deepEqual(await unlock(event({ id: ID, password: 'red-fox-lamp-moon' })), WRONG);
  assert.deepEqual(await unlock(event({ id: OTHER_ID, password: PASSWORD })), WRONG);
  assert.deepEqual(await unlock(event({ id: '../album', password: PASSWORD })), WRONG);
  assert.deepEqual(await unlock(event({ password: PASSWORD })), WRONG);
});

test('a malformed id is never looked up', async () => {
  const loadAccess = mock.fn(async () => ACCESS);

  await setUp({ loadAccess })(event({ id: '../album', password: PASSWORD }));

  assert.equal(loadAccess.mock.callCount(), 0);
});

// Otherwise the quicker reply would say that there is no such album.
test('an unknown album costs one scrypt, the same as a wrong password', async (t) => {
  const scrypt = t.mock.method(crypto, 'scrypt');
  syncBuiltinESMExports();
  t.after(() => {
    scrypt.mock.restore();
    syncBuiltinESMExports();
  });
  const unlock = setUp();

  await unlock(event({ id: ID, password: 'red-fox-lamp-moon' }));
  await unlock(event({ id: OTHER_ID, password: PASSWORD }));

  assert.equal(scrypt.mock.callCount(), 2);
  const [known, unknown] = scrypt.mock.calls.map(({ arguments: [, salt, ...rest] }) =>
    [salt.length, ...rest.slice(0, -1)]);
  assert.deepEqual(unknown, known);
});

test('a body that makes no sense gets the same reply', async () => {
  const unlock = setUp();

  assert.deepEqual(await unlock(rawEvent('not json')), WRONG);
  assert.deepEqual(await unlock(rawEvent(undefined)), WRONG);
  assert.deepEqual(await unlock(rawEvent('null')), WRONG);
  assert.deepEqual(await unlock(event({ id: ID })), WRONG);
  assert.deepEqual(await unlock(event({ id: ID, password: 12345 })), WRONG);
  assert.deepEqual(await unlock(event({ id: ID, password: [PASSWORD] })), WRONG);
});

test('a password over 200 characters is refused, even one that would match', async () => {
  const padded = (length) => PASSWORD.padEnd(length, ' ');
  const unlock = setUp();

  assert.equal((await unlock(event({ id: ID, password: padded(200) }))).statusCode, 204);
  assert.deepEqual(await unlock(event({ id: ID, password: padded(201) })), WRONG);
});

// ── failures ──────────────────────────────────────────────────────────────────

const failsOnce = (value) => {
  let failed = false;
  return async () => {
    if (failed) return value;
    failed = true;
    throw Object.assign(new Error(`secret detail about ${ID}`), { name: 'TimeoutError' });
  };
};

for (const [name, working] of [['loadAccess', ACCESS], ['loadPrivateKey', privateKey]]) {
  test(`a failing ${name} is not a wrong password, and the next request asks again`, async (t) => {
    const logged = captureErrors(t);
    const unlock = setUp({ [name]: failsOnce(working) });

    assert.deepEqual(await unlock(event({ id: ID, password: PASSWORD })), UNAVAILABLE);
    assert.equal((await unlock(event({ id: ID, password: PASSWORD }))).statusCode, 204);
    // The name only: messages can carry the album id.
    assert.deepEqual(logged(), [['Unlock failed:', 'TimeoutError']]);
  });
}

test('a stored key that cannot sign is asked for again', async (t) => {
  captureErrors(t);
  const keys = ['not a key', privateKey];
  const unlock = setUp({ loadPrivateKey: async () => keys.shift() });

  assert.deepEqual(await unlock(event({ id: ID, password: PASSWORD })), UNAVAILABLE);
  assert.equal((await unlock(event({ id: ID, password: PASSWORD }))).statusCode, 204);
});

test('an access file with no password in it is not a wrong password', async (t) => {
  const logged = captureErrors(t);
  const { password, ...damaged } = ACCESS;
  const unlock = setUp({ loadAccess: async () => damaged });

  assert.deepEqual(await unlock(event({ id: ID, password: PASSWORD })), UNAVAILABLE);
  assert.deepEqual(logged(), [['Unlock failed:', 'TypeError']]);
});

// ── S3 and SSM ────────────────────────────────────────────────────────────────

const fakeClient = (reply) => {
  const sent = [];
  return {
    sent,
    send: async ({ constructor, input }) => {
      sent.push([constructor.name, input]);
      return reply();
    },
  };
};

const awsError = (name, status) => () => {
  throw Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
};

test('loadAccess reads the album\'s access file', async () => {
  const s3 = fakeClient(() => ({ Body: { transformToString: async () => JSON.stringify(ACCESS) } }));
  const { loadAccess } = createLoaders({ s3, bucket: 'bucket' });

  assert.deepEqual(await loadAccess(ID), ACCESS);
  assert.deepEqual(s3.sent, [['GetObjectCommand', { Bucket: 'bucket', Key: `access/${ID}.json` }]]);
});

// Anything else read as "no such album" would tell a client with the right
// password that it is wrong.
test('only NoSuchKey means that there is no such album', async () => {
  const load = (reply) => createLoaders({ s3: fakeClient(reply), bucket: 'bucket' }).loadAccess(ID);

  assert.equal(await load(awsError('NoSuchKey', 404)), null);
  await assert.rejects(load(awsError('NoSuchBucket', 404)), /NoSuchBucket/);
  await assert.rejects(load(awsError('AccessDenied', 403)), /AccessDenied/);
  await assert.rejects(load(awsError('NotFound', 404)), /NotFound/);
});

test('loadPrivateKey reads the decrypted parameter', async () => {
  const ssm = fakeClient(() => ({ Parameter: { Value: privateKey } }));
  const { loadPrivateKey } = createLoaders({ ssm, parameter: '/some/key' });

  assert.equal(await loadPrivateKey(), privateKey);
  assert.deepEqual(ssm.sent, [['GetParameterCommand', { Name: '/some/key', WithDecryption: true }]]);
});

// A malformed attempt is refused before anything is sent to AWS.
test('the handler answers with its real dependencies in place', async () => {
  assert.deepEqual(await handler(event({ id: '../album', password: PASSWORD })), WRONG);
});
