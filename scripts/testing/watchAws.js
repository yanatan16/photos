import { writeFileSync } from 'fs';
import { S3Client } from '@aws-sdk/client-s3';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { STSClient } from '@aws-sdk/client-sts';

// For `node --import`: when the program ends, writes which AWS clients it made
// and which settings from a poisoned .env it had, to the file WATCH_REPORT.

const clients = [];

// `super()` runs whatever class is the parent at that moment, so standing in for
// it sees every client that is made, in any module.
for (const Client of [S3Client, CloudFrontClient, STSClient]) {
  Object.setPrototypeOf(Client, new Proxy(Object.getPrototypeOf(Client), {
    construct: (target, args, newTarget) => {
      clients.push(Client.name);
      return Reflect.construct(target, args, newTarget);
    },
  }));
}

process.on('exit', () => {
  const poisoned = Object.entries(process.env)
    .filter(([name, value]) => name === 'POISONED' || /poisoned/.test(value) || name === 'AWS_ACCOUNT_ID')
    .map(([name]) => name);
  writeFileSync(process.env.WATCH_REPORT, JSON.stringify({ clients, poisoned }));
});
