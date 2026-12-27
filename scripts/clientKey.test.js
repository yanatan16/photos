import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { inspect } from 'util';
import { ensureClientKey, KEY_PARAMETER, PUBLIC_KEY_PATH } from './clientKey.js';
import { tempDir } from './testing/tempDir.js';

const { privateKey: STORED_KEY, publicKey: STORED_PUBLIC } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const awsError = (name, message = name) => Object.assign(new Error(message), { name });

// Holds one parameter, as SSM would. `put` replaces what PutParameter does.
const fakeSsm = ({ stored, put } = {}) => {
  const client = {
    stored,
    sent: [],
    async send(command) {
      const name = command.constructor.name;
      client.sent.push([name, command.input]);
      if (name === 'GetParameterCommand') {
        if (client.stored === undefined) throw awsError('ParameterNotFound');
        return { Parameter: { Value: client.stored } };
      }
      if (put) return put(client, command.input);
      client.stored = command.input.Value;
      return {};
    },
  };
  return client;
};

const publicKeyFile = (t) => join(tempDir(t), 'key.pub.pem');
const puts = (client) => client.sent.filter(([name]) => name === 'PutParameterCommand');
const publicHalfOf = (pem) => createPublicKey(pem).export({ type: 'spki', format: 'pem' });

test('the key is kept under its parameter name, and the public half under infra/', () => {
  assert.equal(KEY_PARAMETER, '/photos/client-signing-key');
  assert.equal(PUBLIC_KEY_PATH, fileURLToPath(new URL('../infra/client-signing-key.pub.pem', import.meta.url)));
});

test('with no parameter, stores a new private key and writes its public half', async (t) => {
  const client = fakeSsm();
  const publicKeyPath = publicKeyFile(t);

  assert.deepEqual(await ensureClientKey({ client, publicKeyPath }), { created: true });

  const [[, input]] = puts(client);
  const { Value, ...settings } = input;
  assert.deepEqual(settings, { Name: KEY_PARAMETER, Type: 'SecureString', Overwrite: false });
  assert.match(Value, /^-----BEGIN PRIVATE KEY-----\n/);
  const key = createPrivateKey(Value);
  assert.equal(key.asymmetricKeyType, 'rsa');
  assert.equal(key.asymmetricKeyDetails.modulusLength, 2048);
  assert.equal(readFileSync(publicKeyPath, 'utf8'), publicHalfOf(Value));
});

test('the key is stored before the public half is written', async (t) => {
  const publicKeyPath = publicKeyFile(t);
  let writtenAtPut;
  const client = fakeSsm({
    put: async () => {
      writtenAtPut = existsSync(publicKeyPath);
      return {};
    },
  });

  await ensureClientKey({ client, publicKeyPath });

  assert.equal(writtenAtPut, false);
});

test('with a parameter already there, writes its public half and stores nothing', async (t) => {
  const client = fakeSsm({ stored: STORED_KEY });
  const publicKeyPath = publicKeyFile(t);

  assert.deepEqual(await ensureClientKey({ client, publicKeyPath }), { created: false });

  assert.deepEqual(client.sent, [['GetParameterCommand', { Name: KEY_PARAMETER, WithDecryption: true }]]);
  assert.equal(readFileSync(publicKeyPath, 'utf8'), STORED_PUBLIC);
});

test('a failed read is not taken to mean there is no key', async (t) => {
  const client = { send: async () => { throw awsError('AccessDeniedException', 'not allowed'); } };
  const publicKeyPath = publicKeyFile(t);

  await assert.rejects(ensureClientKey({ client, publicKeyPath }), /not allowed/);
  assert.equal(existsSync(publicKeyPath), false);
});

test('if storing the key fails, no file is written and the error does not hold the key', async (t) => {
  // SSM can quote a rejected value back in its message.
  const client = fakeSsm({
    put: async (_, { Value }) => { throw awsError('ValidationException', `Value '${Value}' is invalid`); },
  });
  const publicKeyPath = publicKeyFile(t);

  const error = await ensureClientKey({ client, publicKeyPath }).then(assert.fail, (e) => e);

  assert.match(error.message, /Could not store.*ValidationException/);
  // inspect covers the stack, any cause and any attached properties.
  assert.doesNotMatch(inspect(error, { depth: Infinity }), /PRIVATE KEY/);
  assert.equal(existsSync(publicKeyPath), false);
});

test('if another run stored a key first, uses that one', async (t) => {
  const client = fakeSsm({
    put: async (self) => {
      self.stored = STORED_KEY;
      throw awsError('ParameterAlreadyExists');
    },
  });
  const publicKeyPath = publicKeyFile(t);

  assert.deepEqual(await ensureClientKey({ client, publicKeyPath }), { created: false });
  assert.equal(readFileSync(publicKeyPath, 'utf8'), STORED_PUBLIC);
});
