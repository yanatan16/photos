// Builds the album list from R2 and from S3 and prints how they differ.
//
//   npm run migrate:compare

import '../env.js';
import { isDeepStrictEqual } from 'util';
import { pathToFileURL } from 'url';
import { createS3Client, getBucketName, getPublicUrl } from '../s3client.js';
import { favoriteKeyFromUrl } from '../favorites.js';
import { assertHasAlbums, loadAlbumList } from '../publishList.js';
import { createR2Client, getR2BucketName, getR2PublicUrl } from './r2client.js';

// ── comparing ─────────────────────────────────────────────────────────────────

const IMAGE_FIELDS = new Set(['url', 'thumbnail', 'web', 'cover']);

export const normalizeHost = (list, url) => {
  const host = url.replace(/\/+$/, '');
  return JSON.parse(JSON.stringify(list, (key, value) => (
    IMAGE_FIELDS.has(key) && typeof value === 'string'
      ? value.replace(/^https?:\/\/[^/]+/, host)
      : value
  )));
};

const changedFields = (a, b, ignore = []) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter(field => !ignore.includes(field) && !isDeepStrictEqual(a[field], b[field]));

// Matches two ordered collections by key, so one missing entry is reported as
// that rather than as every later entry having moved.
const diffKeyed = (a, b, { keyOf, label, order, diffEntry = () => [] }) => {
  const inA = new Map(a.map(entry => [keyOf(entry), entry]));
  const inB = new Map(b.map(entry => [keyOf(entry), entry]));

  const differences = [
    ...[...inA.keys()].filter(key => !inB.has(key)).map(key => `${label(key)}: only in R2`),
    ...[...inB.keys()].filter(key => !inA.has(key)).map(key => `${label(key)}: only in S3`),
    ...[...inA.keys()].filter(key => inB.has(key)).flatMap(key => diffEntry(inA.get(key), inB.get(key))),
  ];

  const shared = (keys, other) => [...keys].filter(key => other.has(key));
  if (!isDeepStrictEqual(shared(inA.keys(), inB), shared(inB.keys(), inA))) {
    differences.push(`${order} differs`);
  }
  return differences;
};

const describe = (name, a, b, fields) =>
  fields.map(field => `${name}: ${field} is ${JSON.stringify(a[field])} in R2, ${JSON.stringify(b[field])} in S3`);

const diffAlbum = (a, b) => [
  ...describe(`album ${a.id}`, a, b, changedFields(a, b, ['photos'])),
  ...diffKeyed(a.photos, b.photos, {
    keyOf: photo => photo.filename,
    label: filename => `album ${a.id}, photo ${filename}`,
    order: `album ${a.id}: photo order`,
    diffEntry: (x, y) => describe(`album ${a.id}, photo ${x.filename}`, x, y, changedFields(x, y)),
  }),
];

export const diffLists = (a, b) => {
  const [left, right] = [a, b].map(list => normalizeHost(list, 'https://any'));

  return [
    ...diffKeyed(left.albums, right.albums, {
      keyOf: album => album.id,
      label: id => `album ${id}`,
      order: 'album order',
      diffEntry: diffAlbum,
    }),
    // Their fields are compared with the albums they belong to.
    ...diffKeyed(left.favorites, right.favorites, {
      keyOf: photo => favoriteKeyFromUrl(photo.url),
      label: key => `favorite ${key}`,
      order: 'favorite order',
    }),
  ];
};

// ── the run ───────────────────────────────────────────────────────────────────

// Returns whether the two sides give the same site.
export const compare = async ({ r2, s3, log = console.log }) => {
  const [fromR2, fromS3] = await Promise.all([loadAlbumList(r2), loadAlbumList(s3)]);
  // Two wrong buckets would otherwise compare as identical.
  assertHasAlbums(fromR2);
  assertHasAlbums(fromS3);

  const differences = diffLists(fromR2, fromS3);
  if (differences.length > 0) {
    differences.forEach(difference => log(difference));
    log(`\n${differences.length} difference(s).`);
    return false;
  }

  const photos = fromR2.albums.reduce((sum, album) => sum + album.photos.length, 0);
  log(`Identical (${fromR2.albums.length} albums, ${photos} photos)`);
  return true;
};

// ── entry point ───────────────────────────────────────────────────────────────

const main = async () => {
  const ok = await compare({
    r2: { client: createR2Client(), bucketName: getR2BucketName(), publicUrl: getR2PublicUrl() },
    s3: { client: createS3Client(), bucketName: getBucketName(), publicUrl: getPublicUrl() },
  });
  if (!ok) process.exitCode = 1;
};

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  main().catch(error => {
    console.error('Error:', error.message);
    process.exit(1);
  });
}
