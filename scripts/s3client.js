import { S3Client } from '@aws-sdk/client-s3';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { SSMClient } from '@aws-sdk/client-ssm';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';

// Settings come from the environment, which each command fills from .env itself
// (env.js). They are read when they are needed, never on import.

const DEFAULT_REGION = 'us-west-2';
const SIGN_IN = 'aws sso login --profile personal';

const region = () => process.env.AWS_REGION || DEFAULT_REGION;

const requireEnv = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} in environment variables`);
  return value;
};

// ── ruling AWS out ────────────────────────────────────────────────────────────

let refusal = null;

// For a program that must never reach AWS, such as the admin's demo. It holds
// until the program ends, whatever settings and sign-in this Mac has.
export const forbidAws = (reason) => { refusal = reason; };

const assertAwsAllowed = () => {
  if (refusal) throw new Error(`Refusing to call AWS: ${refusal}`);
};

// ── account guard ─────────────────────────────────────────────────────────────

// Being signed in to the wrong AWS account is easy and writing there is hard to
// undo, so nothing is sent until the signed-in account is the expected one.
export const createAccountGuard = ({ expected, lookup }) => {
  let account;

  return async () => {
    if (!expected) {
      throw new Error('Missing AWS_ACCOUNT_ID in environment variables. Refusing to call AWS.');
    }

    // The promise is remembered, so parallel first calls share one lookup. A
    // failed lookup is forgotten so that a retry can ask again.
    account ??= lookup().catch((error) => {
      account = undefined;
      throw new Error(
        `Could not check the signed-in AWS account: ${error.message}\nRun \`${SIGN_IN}\` and try again.`,
        { cause: error },
      );
    });

    const actual = await account;
    if (actual !== expected) {
      throw new Error(`Refusing to continue: signed in to AWS account ${actual}, but expected ${expected}.`);
    }
  };
};

const lookupAccount = async () => {
  const { Account } = await new STSClient({ region: region() }).send(new GetCallerIdentityCommand({}));
  return Account;
};

// One guard for the whole process, built on first use so that the environment
// is read after it has been loaded.
let processGuard;

const guard = async () => {
  assertAwsAllowed();
  processGuard ??= createAccountGuard({ expected: process.env.AWS_ACCOUNT_ID, lookup: lookupAccount });
  await processGuard();
};

// Throws unless signed in to the right account.
export const checkSignIn = guard;

// Middleware rather than a call in each script, so that no caller can skip it.
const guarded = (createClient) => {
  assertAwsAllowed();
  const client = createClient();
  client.middlewareStack.add(
    (next) => async (args) => {
      await guard();
      return next(args);
    },
    { step: 'initialize', name: 'accountGuard' },
  );
  return client;
};

// ── clients and config ────────────────────────────────────────────────────────

export const createS3Client = () => guarded(() => new S3Client({ region: region() }));

// CloudFront is a global service that is served from us-east-1.
export const createCloudFrontClient = () => guarded(() => new CloudFrontClient({ region: 'us-east-1' }));

// Not AWS_REGION: the stack is always in us-west-2 (infra/bin/infra.ts) and looks
// for the signing key there. A key anywhere else would only show up as every
// correct password failing.
export const createSsmClient = () => guarded(() => new SSMClient({ region: 'us-west-2' }));

export const getBucketName = () => requireEnv('PHOTOS_BUCKET');

export const getPublicUrl = () => requireEnv('PHOTOS_PUBLIC_URL').replace(/\/+$/, '');
