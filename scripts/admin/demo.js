import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { pathToFileURL } from 'url';
import { parseArgs } from 'util';
import sharp from 'sharp';
import { COVERS_KEY } from '../coversStore.js';
import { makeThumbnail, makeWebSized } from '../derivatives.js';
import { EXIF_CACHE_KEY } from '../exifStore.js';
import { FAVORITES_KEY } from '../favoritesStore.js';
import { createFileLock } from '../fileLock.js';
import { thumbnailKey, webKey } from '../keys.js';
import { createPendingQueue } from '../pendingOriginals.js';
import { forbidAws } from '../s3client.js';
import { contentTypeFor } from '../upload.js';
import { createFakeS3 } from '../testing/fakeS3.js';
import { createService } from './service.js';
import { createStaging } from './staging.js';
import { startAdmin } from './startup.js';

// `npm run admin:demo`: the admin over made-up photos in memory, to practise on
// and to test the page with. It never reads .env, reaches AWS or changes
// anything in the project. What it keeps on disk is in a temporary folder, which
// goes when it ends.
//
// Three addresses, in the demo only, make things go wrong on purpose:
//
//   POST /demo/fail-next-upload   the next photo or original sent fails, once
//   POST /demo/expire-sign-in     everything fails as if signed out of AWS
//   POST /demo/sign-in            signs in again
//
//   curl -X POST -H 'Origin: http://127.0.0.1:5181' http://127.0.0.1:5181/demo/expire-sign-in

const PORT = 5181;
const BUCKET = 'demo';
const IMAGES = 'demo-images';

// ── made-up photos ────────────────────────────────────────────────────────────

const drawPhoto = ({ size: [width, height], colors: [sky, ground] }) => sharp(Buffer.from(`
  <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <linearGradient id="fade" x2="0" y2="1"><stop stop-color="${sky}"/><stop offset="1" stop-color="${ground}"/></linearGradient>
    <rect width="100%" height="100%" fill="url(#fade)"/>
    <circle cx="70%" cy="30%" r="12%" fill="#fff" opacity="0.7"/>
  </svg>`)).jpeg().toBuffer();

const LANDSCAPE = [2400, 1600];
const PORTRAIT = [1600, 2400];
const SQUARE = [1800, 1800];
const PANORAMA = [3000, 1000];
const SMALL = [500, 375];

// `original` says where the full-size photo is, if not in the bucket: 'waiting'
// on this disk, or 'missing'.
const ALBUMS = {
  '2026-lake-weekend': [
    { filename: 'dawn.jpg', size: LANDSCAPE, colors: ['#f6b26b', '#274e6b'], favorite: true },
    { filename: 'pier.jpg', size: PORTRAIT, colors: ['#9fc5e8', '#1c4587'], cover: true },
    { filename: "Jon's canoe.jpg", size: SQUARE, colors: ['#b6d7a8', '#0c343d'] },
    { filename: 'far shore.jpg', size: PANORAMA, colors: ['#cfe2f3', '#38761d'], favorite: true },
    { filename: 'campfire.jpg', size: LANDSCAPE, colors: ['#20124d', '#e69138'] },
  ],
  '2025-autumn-in-the-city': [
    { filename: 'bridge.jpg', size: LANDSCAPE, colors: ['#d9d2e9', '#783f04'] },
    { filename: 'market.jpg', size: PORTRAIT, colors: ['#ffe599', '#990000'], original: 'waiting' },
    { filename: 'old phone.jpg', size: SMALL, colors: ['#eeeeee', '#666666'] },
    { filename: 'rooftops.jpg', size: PANORAMA, colors: ['#ea9999', '#4c1130'], favorite: true },
  ],
  'studio-tests': [
    { filename: 'red.jpg', size: SQUARE, colors: ['#e06666', '#660000'] },
    { filename: 'green.jpg', size: PORTRAIT, colors: ['#93c47d', '#274e13'], original: 'missing' },
    { filename: 'blue.jpg', size: LANDSCAPE, colors: ['#6fa8dc', '#073763'] },
  ],
};

const CAMERA = { camera: 'Demo Camera One', lens: 'Demo 35mm', aperture: 'f/4', iso: 'ISO 200', shutter: '1/250s', focalLength: '35mm' };

const photoTime = (slug, index) => {
  const year = slug.match(/^\d{4}/)?.[0] ?? '2024';
  return new Date(Date.UTC(Number(year), 5, 12, 9 + index)).toISOString();
};

// `objects` is what the bucket starts with, and `waiting` the originals that are
// still on this disk.
const createSeed = async () => {
  const photos = Object.entries(ALBUMS).flatMap(([slug, list]) =>
    list.map((photo, index) => ({ ...photo, slug, key: `${slug}/${photo.filename}`, dateTaken: photoTime(slug, index) })));

  const files = await Promise.all(photos.map(async ({ key, original, ...photo }) => {
    const image = await drawPhoto(photo);
    return {
      stored: {
        ...(!original && { [key]: image }),
        [thumbnailKey(key)]: await makeThumbnail(image),
        [webKey(key)]: await makeWebSized(image),
      },
      waiting: original === 'waiting' ? [{ key, filename: photo.filename, image }] : [],
    };
  }));

  const details = {
    [EXIF_CACHE_KEY]: Object.fromEntries(photos.map(({ key, dateTaken }) => [key, { ...CAMERA, dateTaken }])),
    [FAVORITES_KEY]: photos.filter(({ favorite }) => favorite).map(({ key }) => key),
    [COVERS_KEY]: Object.fromEntries(photos.filter(({ cover }) => cover).map(({ slug, filename }) => [slug, filename])),
  };
  return {
    objects: Object.assign({},
      ...files.map(({ stored }) => stored),
      Object.fromEntries(Object.entries(details).map(([key, value]) => [key, JSON.stringify(value)]))),
    waiting: files.flatMap(({ waiting }) => waiting),
  };
};

// ── things that go wrong ──────────────────────────────────────────────────────

const signedOut = () => Object.assign(new Error('The demo is signed out.'), { name: 'CredentialsProviderError' });

const SENDS = new Set(['PutObjectCommand', 'UploadPartCommand']);

// The fake bucket, slowed down so that progress shows.
const createDemoClient = (client, delayMs) => {
  let failNext = false;
  let isSignedOut = false;

  const assertSignedIn = () => {
    if (isSignedOut) throw signedOut();
  };

  return {
    assertSignedIn,
    controls: {
      'fail-next-upload': () => { failNext = true; },
      'expire-sign-in': () => { isSignedOut = true; },
      'sign-in': () => { isSignedOut = false; },
    },
    client: {
      ...client,
      send: async (command) => {
        assertSignedIn();
        // The files at the root are lists, not photos.
        if (SENDS.has(command.constructor.name) && command.input.Key.includes('/')) {
          await delay(delayMs);
          if (failNext) {
            failNext = false;
            throw new Error('The demo was asked to fail this upload.');
          }
        }
        return client.send(command);
      },
    },
  };
};

// ── the demo ──────────────────────────────────────────────────────────────────

// Everything on disk goes in `dir`. AWS is ruled out for the rest of the program.
export const createDemo = async ({ dir, delayMs = 700 }) => {
  forbidAws('this is the demo.');

  const { objects, waiting } = await createSeed();
  const s3 = createFakeS3(objects);
  const { client, controls, assertSignedIn } = createDemoClient(s3.client, delayMs);

  const inDir = (name) => join(dir, name);
  const lock = (name, options) => createFileLock({ path: inDir(name), ...options });
  const queue = createPendingQueue({ path: inDir('pending-originals.json') });
  const stagedDir = inDir('staged-originals');

  // As if dropped on the admin earlier.
  for (const { key, filename, image } of waiting) {
    const folder = join(stagedDir, randomUUID());
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, filename), image);
    await queue.add({ localPath: join(folder, filename), key });
  }

  const service = createService({
    createClient: () => client,
    bucketName: BUCKET,
    // With no host, so that images come from whichever address the page is at.
    publicUrl: `/${IMAGES}`,
    queue,
    staging: createStaging({ dir: stagedDir, statePath: inDir('admin-state.json') }),
    recordPath: inDir('admin-rename.json'),
    lockAdmin: lock('admin.lock', { timeoutMs: 0 }),
    lockAlbums: lock('album-action.lock', { timeoutMs: 0 }),
    lockEdits: lock('edit.lock', { pollMs: 50 }),
    lockOriginals: lock('originals.lock', { timeoutMs: 0 }),
    clear: async () => {},
    publish: async () => {
      await delay(delayMs);
      assertSignedIn();
    },
    // One try, so that an upload asked to fail does.
    retry: { attempts: 1 },
  });

  const handleOther = async ({ method, segments: [top, ...rest] }) => {
    if (top === IMAGES && method === 'GET' && rest.length > 1) {
      const key = rest.join('/');
      const body = s3.objects.get(key);
      return body ? { type: key.includes('/.') ? 'image/jpeg' : contentTypeFor(key), body } : null;
    }
    if (top === 'demo' && method === 'POST' && rest.length === 1 && Object.hasOwn(controls, rest[0])) {
      controls[rest[0]]();
      return { type: 'application/json; charset=utf-8', body: '{}' };
    }
    return null;
  };

  return { service, handleOther };
};

// ── entry point ───────────────────────────────────────────────────────────────

// `--port 0` picks a free one.
const run = async () => {
  const { values } = parseArgs({ options: { port: { type: 'string', default: String(PORT) } } });
  const dir = mkdtempSync(join(tmpdir(), 'photos-admin-demo-'));
  // However it ends.
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

  await startAdmin({
    ...await createDemo({ dir }),
    port: Number(values.port),
    pageDir: join(dir, 'page'),
    log: (line) => console.log(line.replace('Photos admin:', 'Photos admin demo, with made-up photos:')),
  });
};

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isEntryPoint) {
  run().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  });
}
