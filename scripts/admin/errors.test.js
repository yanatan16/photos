import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AdminError, isSignInError, toAdminError } from './errors.js';

const named = (name, message = name) => Object.assign(new Error(message), { name });

test('a sign-in error is found however deeply it is wrapped', () => {
  for (const name of ['CredentialsProviderError', 'TokenProviderError', 'ExpiredToken', 'ExpiredTokenException', 'InvalidClientTokenId']) {
    const wrapped = new Error('stopped partway', { cause: new Error('could not check', { cause: named(name) }) });
    const mapped = toAdminError(wrapped);

    assert.equal(mapped.status, 401);
    assert.equal(mapped.code, 'sign-in');
    assert.equal(mapped.command, 'aws sso login --profile personal');
    assert.equal(mapped.cause, wrapped);
    // Being offline looks the same, so the text says what actually happened.
    assert.match(mapped.message, /may have expired[\s\S]*offline[\s\S]*stopped partway/);
  }
});

test('other failures are not taken for an expired sign-in', () => {
  const loop = new Error('a');
  loop.cause = new Error('b', { cause: loop });

  for (const error of [loop, named('AccessDenied'), new Error('socket hang up'), undefined]) {
    assert.equal(isSignInError(error), false);
  }
  const mapped = toAdminError(new Error('socket hang up'));
  assert.deepEqual([mapped.status, mapped.code, mapped.message], [500, undefined, 'socket hang up']);
});

test('an AdminError is passed on, and a held lock and a full disk have their own', () => {
  const own = new AdminError('No.', { status: 409, code: 'busy' });
  assert.equal(toAdminError(own), own);

  const locked = toAdminError(new Error('x', { cause: Object.assign(new Error('held'), { code: 'ELOCKED' }) }));
  assert.deepEqual([locked.status, locked.code, locked.message], [409, 'busy', 'x']);
  const full = toAdminError(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
  assert.deepEqual([full.status, full.code], [507, 'disk-full']);
});
