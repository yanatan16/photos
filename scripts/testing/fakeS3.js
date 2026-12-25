import { createHash, randomUUID } from 'crypto';
import { Readable } from 'stream';

// An in-memory S3 for tests: enough of the client for the commands the scripts
// send, failing the way S3 does.

const PAGE_SIZE = 1000;

const s3Error = (name, status) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

const toBuffer = async (body = '') => {
  if (typeof body === 'string' || body instanceof Uint8Array) return Buffer.from(body);
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

// As S3 does it: the MD5 of the content, except that an object uploaded in parts
// gets a hash of its parts' hashes, marked with their number.
const md5 = (body) => createHash('md5').update(body).digest('hex');
const etagOf = (body, parts) => (parts ? `"${md5(md5(body))}-${parts}"` : `"${md5(body)}"`);

// 'bytes=0-99', 'bytes=100-' or 'bytes=-100'.
const slice = (buffer, range) => {
  if (!range) return buffer;
  const [, from, to] = range.match(/^bytes=(\d*)-(\d*)$/);
  if (from === '') return buffer.subarray(Math.max(0, buffer.length - Number(to)));
  if (Number(from) >= buffer.length) throw s3Error('InvalidRange', 416);
  return buffer.subarray(Number(from), to === '' ? undefined : Number(to) + 1);
};

const bodyOf = (buffer) => Object.assign(Readable.from([buffer]), {
  transformToString: async () => buffer.toString('utf8'),
  transformToByteArray: async () => new Uint8Array(buffer),
});

export const createFakeS3 = (initial = {}) => {
  const objects = new Map(Object.entries(initial).map(([key, body]) => [key, Buffer.from(body)]));
  const details = new Map();
  const failures = new Map();
  // Uploads in several parts that are not finished: ID → its input and its parts.
  const multiparts = new Map();
  const started = new Date();

  const failureId = (commandName, key) => `${commandName} ${key}`;

  const store = (key, body, { ContentType, CacheControl }) => {
    objects.set(key, body);
    details.set(key, { ContentType, CacheControl, LastModified: new Date() });
    return { ETag: etagOf(body) };
  };

  const describe = (key, missing) => {
    if (!objects.has(key)) throw s3Error(missing, 404);
    const { parts, ...rest } = details.get(key) ?? {};
    const body = objects.get(key);
    return { LastModified: started, ...rest, ContentLength: body.length, ETag: etagOf(body, parts) };
  };

  const commands = {
    GetObjectCommand: ({ Key, Range }) => {
      const found = describe(Key, 'NoSuchKey');
      const part = slice(objects.get(Key), Range);
      return { ...found, ContentLength: part.length, Body: bodyOf(part) };
    },
    HeadObjectCommand: ({ Key }) => describe(Key, 'NotFound'),
    PutObjectCommand: async (input) => store(input.Key, await toBuffer(input.Body), input),
    CreateMultipartUploadCommand: (input) => {
      const UploadId = `upload-${randomUUID()}`;
      multiparts.set(UploadId, { input, parts: new Map() });
      return { UploadId };
    },
    UploadPartCommand: async ({ UploadId, PartNumber, Body }) => {
      const body = await toBuffer(Body);
      multiparts.get(UploadId).parts.set(PartNumber, body);
      return { ETag: etagOf(body) };
    },
    CompleteMultipartUploadCommand: ({ Key, UploadId, MultipartUpload: { Parts } }) => {
      const { input, parts } = multiparts.get(UploadId);
      multiparts.delete(UploadId);
      store(Key, Buffer.concat(Parts.map(({ PartNumber }) => parts.get(PartNumber))), input);
      details.set(Key, { ...details.get(Key), parts: parts.size });
      return { ETag: describe(Key, 'NoSuchKey').ETag };
    },
    AbortMultipartUploadCommand: ({ UploadId }) => {
      multiparts.delete(UploadId);
      return {};
    },
    CopyObjectCommand: (input) => {
      const [, ...path] = input.CopySource.replace(/^\//, '').split('/');
      const source = decodeURIComponent(path.join('/'));
      const found = describe(source, 'NoSuchKey');
      // A copy is written whole, so a copied multipart object gets a plain ETag.
      const { ETag } = store(input.Key, objects.get(source), input.MetadataDirective === 'REPLACE' ? input : found);
      return { CopyObjectResult: { ETag } };
    },
    // S3 reports success for a key that does not exist.
    DeleteObjectCommand: ({ Key }) => {
      objects.delete(Key);
      details.delete(Key);
      return {};
    },
    // The token is the last key of the page before, so that deleting while
    // paging skips nothing, as in S3.
    ListObjectsV2Command: ({ Prefix = '', ContinuationToken, MaxKeys = PAGE_SIZE }) => {
      const after = ContinuationToken && Buffer.from(ContinuationToken);
      const keys = [...objects.keys()]
        .filter(key => key.startsWith(Prefix) && (!after || Buffer.compare(Buffer.from(key), after) > 0))
        // S3 orders by UTF-8 bytes.
        .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const page = keys.slice(0, MaxKeys);
      const truncated = keys.length > page.length;
      return {
        Contents: page.length === 0 ? undefined : page.map((Key) => {
          const { ContentLength, LastModified, ETag } = describe(Key);
          return { Key, Size: ContentLength, LastModified, ETag };
        }),
        KeyCount: page.length,
        IsTruncated: truncated,
        NextContinuationToken: truncated ? page.at(-1) : undefined,
      };
    },
  };

  const client = {
    send: async (command) => {
      const name = command.constructor.name;
      const { input } = command;
      const failure = failures.get(failureId(name, input.Key ?? input.Prefix ?? ''));
      if (failure) throw failure;
      if (!commands[name]) throw new Error(`fakeS3 does not support ${name}`);
      return commands[name](input);
    },
    // Read by lib-storage's Upload.
    config: {
      requestHandler: {},
      forcePathStyle: true,
      requestChecksumCalculation: async () => 'WHEN_REQUIRED',
      endpoint: async () => ({ protocol: 'https:', hostname: 's3.invalid' }),
    },
  };

  return {
    client,
    objects,
    // Gives an object the ETag of one uploaded in several parts.
    markMultipart: (key, parts = 2) => { details.set(key, { ...details.get(key), parts }); },
    // Every such call fails until it is set again with no error.
    failOn: (commandName, key, error) => { failures.set(failureId(commandName, key), error); },
  };
};
