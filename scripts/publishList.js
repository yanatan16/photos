import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { readFileSync, unlinkSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createS3Client, getBucketName, getPublicUrl } from './s3client.js';
import { createJsonStore, isMissingObject } from './jsonStore.js';
import { listAllObjects } from './s3list.js';
import { FAVORITES_KEY } from './favoritesStore.js';
import { COVERS_KEY } from './coversStore.js';
import { LENS_OVERRIDES_KEY } from './lensOverridesStore.js';
import { EXIF_CACHE_KEY } from './exifStore.js';
import { albumSummary, buildAlbumList } from './albumList.js';
import { syncBlog } from './blogSync.js';

const PHOTOS_KEY = 'data/photos.json';
const SUMMARY_KEY = 'albums.json';

const LOCK_PATH = fileURLToPath(new URL('../.publish.lock', import.meta.url));

// ── loading ───────────────────────────────────────────────────────────────────

// Every store is strict: publishing without favorites or covers because a read
// failed would replace a good live list with a wrong one.
export const loadAlbumList = async ({ client, bucketName, publicUrl }) => {
  const load = (key, fallback) => createJsonStore(key, fallback, { client, bucketName }).load();

  const [objects, exifCache, albumCovers, favoriteKeys, lensOverrides] = await Promise.all([
    listAllObjects(client, bucketName),
    load(EXIF_CACHE_KEY, {}),
    load(COVERS_KEY, {}),
    load(FAVORITES_KEY, []),
    load(LENS_OVERRIDES_KEY, {}),
  ]);

  return buildAlbumList(objects, publicUrl, { exifCache, albumCovers, favoriteKeys, lensOverrides });
};

// An empty list is far more likely the wrong bucket than a site with no photos.
export const assertHasAlbums = ({ albums }) => {
  if (albums.length === 0) {
    throw new Error('Refusing to publish: found no albums. Check PHOTOS_BUCKET.');
  }
};

// ── the published documents ───────────────────────────────────────────────────

export const createS3Documents = ({ client, bucketName }) => ({
  // null when the object does not exist yet.
  read: async (key) => {
    try {
      const response = await client.send(new GetObjectCommand({ Bucket: bucketName, Key: key }));
      return await response.Body.transformToString();
    } catch (error) {
      if (isMissingObject(error)) return null;
      throw error;
    }
  },
  // no-cache: browsers and the CDN must revalidate, or a change would not show.
  write: async (key, body) => {
    await client.send(new PutObjectCommand({
      Bucket: bucketName,
      Key: key,
      Body: body,
      ContentType: 'application/json',
      CacheControl: 'no-cache',
    }));
  },
});

// ── lock ──────────────────────────────────────────────────────────────────────

const isRunning = (pid) => {
  try {
    // Signal 0 sends nothing; it only checks that the process exists.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to someone else.
    return error.code === 'EPERM';
  }
};

const ignoreMissing = (operation) => {
  try {
    return operation();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
};

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Keeps two terminals from publishing at once, where the slower one could
// overwrite the newer list with an older one.
export const createFileLock = ({
  path = LOCK_PATH,
  timeoutMs = 60_000,
  pollMs = 500,
  isAlive = isRunning,
} = {}) => async () => {
  const deadline = Date.now() + timeoutMs;
  const readHolder = () => ignoreMissing(() => readFileSync(path, 'utf8'));
  const remove = () => ignoreMissing(() => unlinkSync(path));

  for (;;) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx' });
      return () => {
        if (readHolder() === String(process.pid)) remove();
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }

    const holder = readHolder();
    // Released between the two calls.
    if (holder === null) continue;

    // An empty file is one whose owner has not written its ID yet.
    const pid = Number(holder);
    if (pid > 0 && !isAlive(pid)) {
      remove();
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(`Another publish (process ${holder}) still holds the lock. If none is running, delete ${path}`);
    }
    await delay(pollMs);
  }
};

// ── publishing ────────────────────────────────────────────────────────────────

export const createPublisher = ({ load, read, write, syncBlog, lock }) => {
  // Returns whether the summary the blog reads changed.
  const writeList = async () => {
    const release = await lock();
    try {
      const list = await load();
      assertHasAlbums(list);

      // Shown after a publish, because a list with the wrong host looks fine
      // until its images fail to load.
      const { host } = new URL(list.albums[0].cover);
      const summary = JSON.stringify({ albums: albumSummary(list.albums) });
      const changed = (await read(SUMMARY_KEY)) !== summary;

      await write(PHOTOS_KEY, JSON.stringify(list));
      await write(SUMMARY_KEY, summary);

      return { changed, result: { albums: list.albums.length, favorites: list.favorites.length, host } };
    } finally {
      release();
    }
  };

  const publishOnce = async () => {
    const { changed, result } = await writeList();

    if (changed) {
      try {
        await syncBlog();
      } catch (error) {
        console.warn(`\nWarning: the blog was not told to sync: ${error.message}`);
      }
    }

    return result;
  };

  let current = null;
  let followUp = null;

  const start = () => {
    current = publishOnce().finally(() => { current = null; });
    return current;
  };

  // A publish already under way may have read the bucket before the caller's
  // change, so later callers need another one — but one between them is enough.
  return () => {
    if (followUp) return followUp;
    if (!current) return start();

    followUp = current.catch(() => {}).then(() => {
      followUp = null;
      return start();
    });
    return followUp;
  };
};

// ── wired to S3 ───────────────────────────────────────────────────────────────

// Built on first use, so that importing this module needs no configuration.
const documents = () => createS3Documents({ client: createS3Client(), bucketName: getBucketName() });

export const loadLiveAlbumList = () => loadAlbumList({
  client: createS3Client(),
  bucketName: getBucketName(),
  publicUrl: getPublicUrl(),
});

export const publishList = createPublisher({
  load: loadLiveAlbumList,
  read: (key) => documents().read(key),
  write: (key, body) => documents().write(key, body),
  syncBlog,
  lock: createFileLock(),
});

export const publishedMessage = ({ albums, favorites, host }) =>
  `Published ${albums} album(s), ${favorites} favorite(s), with images from ${host}.`;

// For command-line scripts, whose own change has already been saved by the time
// they publish: a failure has to say so, and still fail the command. Returns
// whether it published.
export const publishAfterChange = async (publish = publishList) => {
  try {
    console.log(publishedMessage(await publish()));
    return true;
  } catch (error) {
    console.error(`\nYour change was saved, but it is not live yet: ${error.message}\nRun \`npm run publish\` to try again.`);
    process.exitCode = 1;
    return false;
  }
};
