import { finished } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  paginateListObjectsV2,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import yazl from 'yazl';
import { slugFromName } from '../../scripts/albumNames.js';
import { albumJsonKey, fullKey, isAlbumId, zipFingerprint, zipKey } from '../../scripts/clientAlbumFormat.js';

// Kept back from the Lambda's time, to stop the upload and record the failure.
const RESERVED_MS = 30_000;
const SAVE_ATTEMPTS = 5;
const MIN_PART_SIZE = 16 * 1024 * 1024;
// S3 takes 10,000 parts at most, and a zip is a little larger than its photos.
const TARGET_PARTS = 9000;
// The same for every entry of every run, so that two runs for the same photos,
// which share an address, give identical bytes.
const ENTRY_MTIME = new Date('2000-01-01T00:00:00.000Z');

const namedError = (name) => Object.assign(new Error(name), { name });

// The name only: messages can carry the album id or a filename.
const logError = (what, error) => console.error(`${what}:`, error.name);

const isReady = (zip, fingerprint) => zip?.state === 'ready' && zip.fingerprint === fingerprint;

const uploadZip = async ({ store, id, photos, key, filename, availableMs }) => {
  const zip = new yazl.ZipFile();
  const stopping = new AbortController();
  const { signal } = stopping;
  let original;

  // Neither yazl nor pipe() passes on a broken stream, so whatever fails first
  // has to end all the rest, or the build would wait for ever.
  const stop = (error) => stopping.abort(error);
  signal.addEventListener('abort', () => {
    original?.destroy();
    zip.outputStream.destroy(signal.reason);
  });
  zip.on('error', stop);
  zip.outputStream.on('error', stop);

  const openOriginal = async (photo, callback) => {
    try {
      original = await store.openOriginal(fullKey(id, photo.filename), photo.fullTag);
      // Unlike an 'error' listener, this notices a stream that just closes.
      finished(original, { writable: false }, (error) => { if (error) stop(error); });
      if (signal.aborted) original.destroy();
      else callback(null, original);
    } catch (error) {
      stop(error);
    }
  };

  const timer = setTimeout(() => stop(namedError('OutOfTime')), Math.max(0, availableMs));
  try {
    for (const photo of photos) {
      // Lazily, so that no connection to S3 sits idle until its turn comes.
      zip.addReadStreamLazy(
        photo.filename,
        { compress: false, size: photo.fullSize, mtime: ENTRY_MTIME },
        (callback) => openOriginal(photo, callback),
      );
    }
    zip.end();

    const totalBytes = photos.reduce((sum, { fullSize }) => sum + fullSize, 0);
    return await store.putZip(key, zip.outputStream, { filename, totalBytes, signal });
  } catch (error) {
    stop(error);
    // What failed first, not what failed because of it.
    throw signal.reason;
  } finally {
    clearTimeout(timer);
  }
};

export const createZipBuilder = ({ store, now = Date.now }) => {
  // Null if the album is gone or has other photos than the fingerprint says.
  const loadMatching = async (id, fingerprint) => {
    const loaded = await store.loadAlbum(id);
    return loaded && fingerprint && zipFingerprint(loaded.album.photos) === fingerprint ? loaded : null;
  };

  // Gives the zip that the album has afterwards, or null as above. A ready zip of
  // the same photos stays: another run made it, or this one did and S3's reply
  // was lost.
  const record = async (id, zip) => {
    for (let attempt = 1; ; attempt += 1) {
      const loaded = await loadMatching(id, zip.fingerprint);
      if (!loaded) return null;
      if (isReady(loaded.album.zip, zip.fingerprint)) return loaded.album.zip;

      try {
        await store.saveAlbum(id, { ...loaded.album, zip }, loaded.etag);
        return zip;
      } catch (error) {
        if (error.code !== 'ECONFLICT' || attempt === SAVE_ATTEMPTS) throw error;
      }
    }
  };

  // Neither may fail the build. What is left behind is removed after the album's
  // next zip.
  const listZips = async (id) => {
    try {
      return await store.listZips(id);
    } catch (error) {
      logError('Zip tidying failed', error);
      return [];
    }
  };

  const removeZips = async (keys) => {
    try {
      for (const key of keys) await store.remove(key);
    } catch (error) {
      logError('Zip tidying failed', error);
    }
  };

  // Records how the build ended, and removes the other zips if the album has a
  // ready one afterwards. They are listed first, so that a zip which another run
  // adds once this one is recorded is not among them.
  const finish = async (id, zip) => {
    const keys = await listZips(id);
    const current = await record(id, zip);
    if (current?.state === 'ready') await removeZips(keys.filter((key) => `/${key}` !== current.url));
    return current;
  };

  return async ({ id, fingerprint }, { getRemainingTimeInMillis }) => {
    if (!isAlbumId(id)) {
      logError('Zip failed', namedError('InvalidAlbumId'));
      return { state: 'failed' };
    }

    const failed = {
      state: 'failed', fingerprint, startedAt: new Date(now()).toISOString(), url: null, size: null,
    };

    try {
      const loaded = await loadMatching(id, fingerprint);
      if (!loaded) return { state: 'skipped' };
      const { album } = loaded;
      if (isReady(album.zip, fingerprint)) return { state: 'ready' };

      const slug = slugFromName(album.name) || 'photos';
      const key = zipKey(id, fingerprint, slug);
      const size = await uploadZip({
        store,
        id,
        photos: album.photos,
        key,
        filename: `${slug}.zip`,
        availableMs: getRemainingTimeInMillis() - RESERVED_MS,
      });

      if (await finish(id, { ...failed, state: 'ready', url: `/${key}`, size })) return { state: 'ready' };
      await removeZips([key]);
      return { state: 'skipped' };
    } catch (error) {
      logError('Zip failed', error);
    }

    // This run's own zip is never removed here, even if it was stored: another run
    // for the same photos may have just recorded one at the same address. If none
    // did, nothing links to it, and the album's next build removes it.
    try {
      const current = await finish(id, failed);
      if (current?.state === 'ready') return { state: 'ready' };
    } catch (error) {
      logError('Zip failure not recorded', error);
    }
    return { state: 'failed' };
  };
};

export const createStore = ({ s3, bucket }) => ({
  loadAlbum: async (id) => {
    try {
      const { Body, ETag } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: albumJsonKey(id) }));
      return { album: JSON.parse(await Body.transformToString()), etag: ETag };
    } catch (error) {
      if (error.name === 'NoSuchKey') return null;
      throw error;
    }
  },

  saveAlbum: async (id, album, etag) => {
    try {
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: albumJsonKey(id),
        Body: JSON.stringify(album),
        ContentType: 'application/json',
        CacheControl: 'no-store',
        IfMatch: etag,
      }));
    } catch (error) {
      if (![409, 412].includes(error.$metadata?.httpStatusCode)) throw error;
      throw Object.assign(namedError('Conflict'), { code: 'ECONFLICT' });
    }
  },

  openOriginal: async (key, tag) => {
    const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, IfMatch: tag }));
    return Body;
  },

  putZip: async (key, stream, { filename, totalBytes, signal }) => {
    // Upload's own way to abort returns while requests are still under way, and
    // one of them could store a part after the others were deleted. This way it
    // waits for them to end, and then deletes the parts.
    const client = {
      config: s3.config,
      send: (command) => s3.send(
        command,
        command instanceof AbortMultipartUploadCommand ? {} : { abortSignal: signal },
      ),
    };
    const upload = new Upload({
      client,
      queueSize: 4,
      partSize: Math.max(MIN_PART_SIZE, Math.ceil(totalBytes / TARGET_PARTS)),
      params: {
        Bucket: bucket,
        Key: key,
        Body: stream,
        ContentType: 'application/zip',
        ContentDisposition: `attachment; filename="${filename.replace(/[^\w.' -]/g, '_')}"`,
      },
    });
    let size = 0;
    upload.on('httpUploadProgress', ({ loaded }) => { size = loaded; });
    await upload.done();
    return size;
  },

  // Originals sit directly in full/, and a zip one folder further down.
  listZips: async (id) => {
    const prefix = `p/${id}/full/`;
    const keys = [];
    for await (const { Contents = [] } of paginateListObjectsV2({ client: s3 }, { Bucket: bucket, Prefix: prefix })) {
      keys.push(...Contents.map(({ Key }) => Key));
    }
    return keys.filter((key) => /^[^/]+\/[^/]+\.zip$/.test(key.slice(prefix.length)));
  },

  remove: async (key) => {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  },
});

let build;

export const handler = async (event, context) => {
  build ??= createZipBuilder({
    store: createStore({ s3: new S3Client({}), bucket: process.env.PRIVATE_BUCKET }),
  });
  return build(event, context);
};
