import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, normalizePassword, verifyPassword } from './clientPassword.js';

test('normalizePassword evens out capitals, spaces and hyphens', () => {
  assert.equal(normalizePassword(' Red  Fox-Lamp Sun '), 'red-fox-lamp-sun');
  assert.equal(normalizePassword('-red - fox\t\nlamp--sun-'), 'red-fox-lamp-sun');
  assert.equal(normalizePassword('red-fox-lamp-sun'), 'red-fox-lamp-sun');
});

test('a password verifies however it was typed', async () => {
  const stored = await hashPassword('red-fox-lamp-sun');

  assert.equal(await verifyPassword('red-fox-lamp-sun', stored), true);
  assert.equal(await verifyPassword(' Red  Fox-Lamp Sun ', stored), true);
});

test('a password hashed as typed verifies in its plain form', async () => {
  assert.equal(await verifyPassword('red-fox-lamp-sun', await hashPassword(' Red  Fox-Lamp Sun ')), true);
});

test('a wrong password does not verify', async () => {
  const stored = await hashPassword('red-fox-lamp-sun');

  assert.equal(await verifyPassword('red-fox-lamp-moon', stored), false);
  assert.equal(await verifyPassword('', stored), false);
});

test('two hashes of one password differ', async () => {
  const [one, two] = [await hashPassword('red-fox-lamp-sun'), await hashPassword('red-fox-lamp-sun')];

  assert.notEqual(one.salt, two.salt);
  assert.notEqual(one.hash, two.hash);
});

test('a hash is a 16-byte salt and 32 bytes, both base64', async () => {
  const { salt, hash, ...rest } = await hashPassword('red-fox-lamp-sun');

  assert.deepEqual(rest, {});
  assert.match(salt, /^[A-Za-z0-9+/]{22}==$/);
  assert.match(hash, /^[A-Za-z0-9+/]{43}=$/);
});

// Stored hashes outlive the code: a changed cost would lock every client out.
// The expected value was made with Python's hashlib.scrypt.
test('a stored hash keeps verifying', async () => {
  const stored = {
    salt: 'AAECAwQFBgcICQoLDA0ODw==',
    hash: 'XXVqj+p0BY0U+v7QAeZKgsM38rDGXDBqVMuvp3KNDOQ=',
  };

  assert.equal(await verifyPassword('red-fox-lamp-sun', stored), true);
});
