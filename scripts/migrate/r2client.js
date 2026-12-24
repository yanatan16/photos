import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import dotenv from 'dotenv';

dotenv.config();

const READ_COMMANDS = [ListObjectsV2Command, GetObjectCommand, HeadObjectCommand];

const requireEnv = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} in environment variables`);
  return value;
};

// R2 holds the only other copy of the photos until the move is verified, so a
// write is made impossible here rather than merely absent from the callers.
export const createReadOnlyClient = (client) => ({
  send: async (command, options) => {
    if (!READ_COMMANDS.includes(command.constructor)) {
      throw new Error(`R2 is read-only: refusing to send ${command.constructor.name}`);
    }
    return client.send(command, options);
  },
});

export const createR2Client = () => createReadOnlyClient(new S3Client({
  region: 'auto',
  endpoint: `https://${requireEnv('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: requireEnv('R2_ACCESS_KEY_ID'),
    secretAccessKey: requireEnv('R2_SECRET_ACCESS_KEY'),
  },
}));

export const getR2BucketName = () => requireEnv('R2_BUCKET_NAME');

export const getR2PublicUrl = () => requireEnv('R2_PUBLIC_URL').replace(/\/+$/, '');
