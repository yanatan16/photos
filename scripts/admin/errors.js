const SIGN_IN_COMMAND = 'aws sso login --profile personal';

// `code` tells the page which failure it is; `command` is one for the person to
// run in a terminal.
export class AdminError extends Error {
  constructor(message, { status = 500, code, command, cause } = {}) {
    super(message, { cause });
    this.name = 'AdminError';
    this.status = status;
    this.code = code;
    this.command = command;
  }
}

// From the credential providers, then from the services themselves.
const SIGN_IN_ERRORS = new Set([
  'CredentialsProviderError',
  'TokenProviderError',
  'ExpiredToken',
  'ExpiredTokenException',
  'TokenRefreshRequired',
  'InvalidToken',
  'InvalidAccessKeyId',
  'InvalidClientTokenId',
  'UnrecognizedClientException',
]);

// The error and everything that caused it, stopping if they form a loop.
const chainOf = (error) => {
  const chain = new Set();
  for (let current = error; current instanceof Error && !chain.has(current); current = current.cause) {
    chain.add(current);
  }
  return [...chain];
};

export const isSignInError = (error) => chainOf(error).some(({ name }) => SIGN_IN_ERRORS.has(name));

const hasCode = (error, code) => chainOf(error).some(link => link.code === code);

export const toAdminError = (error) => {
  if (error instanceof AdminError) return error;
  if (isSignInError(error)) {
    // Being offline can look the same, so the original message is kept.
    return new AdminError('AWS could not confirm the sign-in. It may have expired, or this Mac may be offline. '
      + `Sign in, then try again.\n${error.message}`, {
      status: 401, code: 'sign-in', command: SIGN_IN_COMMAND, cause: error,
    });
  }
  if (hasCode(error, 'ENOSPC')) {
    return new AdminError('This disk is full. Free some space, then try again.', {
      status: 507, code: 'disk-full', cause: error,
    });
  }
  if (hasCode(error, 'ELOCKED')) {
    return new AdminError(error.message, { status: 409, code: 'busy', cause: error });
  }
  return new AdminError(error?.message ?? String(error), { cause: error });
};
