import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { ListDistributionsCommand } from '@aws-sdk/client-cloudfront';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import {
  createAccountGuard,
  createS3Client,
  createCloudFrontClient,
  createSsmClient,
  getBucketName,
  getPublicUrl,
} from './s3client.js';

// A lookup that counts its calls, so a test can prove AWS was (not) asked.
const countingLookup = (account) => {
  const lookup = async () => {
    lookup.calls += 1;
    return account;
  };
  lookup.calls = 0;
  return lookup;
};

test('guard allows the expected account', async () => {
  const guard = createAccountGuard({ expected: '111111111111', lookup: countingLookup('111111111111') });
  await guard();
});

test('guard refuses a different account', async () => {
  const guard = createAccountGuard({ expected: '111111111111', lookup: async () => '222222222222' });
  await assert.rejects(guard, /signed in to AWS account 222222222222.*expected 111111111111/s);
  // Remembering the answer must not turn a refusal into a pass.
  await assert.rejects(guard, /signed in to AWS account 222222222222/);
});

test('guard refuses when AWS_ACCOUNT_ID is unset, without calling AWS', async () => {
  const lookup = countingLookup('222222222222');
  const guard = createAccountGuard({ expected: undefined, lookup });
  await assert.rejects(guard, /AWS_ACCOUNT_ID/);
  assert.equal(lookup.calls, 0);
});

test('guard looks the account up once for many calls', async () => {
  const lookup = countingLookup('111111111111');
  const guard = createAccountGuard({ expected: '111111111111', lookup });
  await Promise.all([guard(), guard(), guard()]);
  await guard();
  assert.equal(lookup.calls, 1);
});

test('guard explains an expired sign-in', async () => {
  const guard = createAccountGuard({
    expected: '111111111111',
    lookup: async () => { throw new Error('Token is expired'); },
  });
  await assert.rejects(guard, /Token is expired.*aws sso login --profile personal/s);
});

test('guard asks again after a failed lookup', async () => {
  let calls = 0;
  const guard = createAccountGuard({
    expected: '111111111111',
    lookup: async () => {
      calls += 1;
      if (calls === 1) throw new Error('socket hang up');
      return '111111111111';
    },
  });
  await assert.rejects(guard, /socket hang up/);
  await guard();
});

// With no expected account the guard refuses before anything leaves the
// machine. The fake endpoint and keys keep a missing guard from reaching AWS.
test('every client runs the guard before every command', async () => {
  delete process.env.AWS_ACCOUNT_ID;
  process.env.AWS_ENDPOINT_URL = 'http://127.0.0.1:1';
  process.env.AWS_ACCESS_KEY_ID = 'fake';
  process.env.AWS_SECRET_ACCESS_KEY = 'fake';

  await assert.rejects(
    createS3Client().send(new ListObjectsV2Command({ Bucket: 'bucket' })),
    /AWS_ACCOUNT_ID/,
  );
  await assert.rejects(
    createCloudFrontClient().send(new ListDistributionsCommand({})),
    /AWS_ACCOUNT_ID/,
  );
  await assert.rejects(
    createSsmClient().send(new GetParameterCommand({ Name: 'name' })),
    /AWS_ACCOUNT_ID/,
  );
});

// The stack is in us-west-2 whatever the setting says, and reads its key there.
test('the SSM client ignores AWS_REGION', async (t) => {
  const { AWS_REGION } = process.env;
  t.after(() => {
    if (AWS_REGION === undefined) delete process.env.AWS_REGION;
    else process.env.AWS_REGION = AWS_REGION;
  });
  process.env.AWS_REGION = 'eu-west-1';

  assert.equal(await createSsmClient().config.region(), 'us-west-2');
});

test('getBucketName reads PHOTOS_BUCKET and refuses when unset', () => {
  process.env.PHOTOS_BUCKET = 'bucket';
  assert.equal(getBucketName(), 'bucket');
  delete process.env.PHOTOS_BUCKET;
  assert.throws(getBucketName, /PHOTOS_BUCKET/);
});

test('getPublicUrl drops trailing slashes and refuses when unset', () => {
  process.env.PHOTOS_PUBLIC_URL = 'https://example.com//';
  assert.equal(getPublicUrl(), 'https://example.com');
  delete process.env.PHOTOS_PUBLIC_URL;
  assert.throws(getPublicUrl, /PHOTOS_PUBLIC_URL/);
});
