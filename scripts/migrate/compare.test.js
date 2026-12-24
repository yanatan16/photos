import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, diffLists, normalizeHost } from './compare.js';

const list = (host, { filename = 'DSCF4036 1.jpg', date = '2026-01-01T00:00:00.000Z' } = {}) => {
  const photo = {
    url: `${host}/ute-100-2026/${filename}`,
    thumbnail: `${host}/ute-100-2026/.thumbnails/${filename}`,
    web: `${host}/ute-100-2026/.web/${filename}`,
    filename,
    date,
  };
  return {
    albums: [{ id: 'ute-100-2026', name: 'Ute 100', cover: photo.thumbnail, photos: [photo] }],
    favorites: [photo],
  };
};

test('normalizeHost moves every image URL to the given host, leaving spaces alone', () => {
  assert.deepEqual(normalizeHost(list('https://pub.r2.dev'), 'https://cdn.test/'), list('https://cdn.test'));
});

test('diffLists is empty when only the image host differs', () => {
  assert.deepEqual(diffLists(list('https://pub.r2.dev'), list('https://cdn.test')), []);
});

test('diffLists names the album and photo that differ', () => {
  const differences = diffLists(
    list('https://a.test'),
    list('https://b.test', { date: '2026-02-02T00:00:00.000Z' }),
  );
  assert.ok(differences.some(d => d.includes('ute-100-2026') && d.includes('DSCF4036 1.jpg') && d.includes('date')),
    differences.join('\n'));
});

test('diffLists reports missing albums, photos, favorites and order', () => {
  const full = list('https://a.test');
  assert.match(diffLists(full, { albums: [], favorites: full.favorites }).join('\n'), /ute-100-2026.*only in R2/);
  assert.match(diffLists(full, list('https://a.test', { filename: 'b.jpg' })).join('\n'), /DSCF4036 1\.jpg.*only in R2/);
  assert.match(diffLists(full, { ...full, favorites: [] }).join('\n'), /favorite.*only in R2/);

  const second = { ...full.albums[0], id: 'italy' };
  const one = { albums: [full.albums[0], second], favorites: [] };
  const other = { albums: [second, full.albums[0]], favorites: [] };
  assert.match(diffLists(one, other).join('\n'), /album order/);
});

test('diffLists names a favorite with a bare % in its name', () => {
  const full = list('https://a.test', { filename: '100% 1.jpg' });
  assert.match(diffLists(full, { ...full, favorites: [] }).join('\n'), /favorite ute-100-2026\/100% 1\.jpg: only in R2/);
});

const fakeBucket = (keys, stored = {}) => ({
  send: async ({ constructor, input }) => {
    if (constructor.name === 'ListObjectsV2Command') {
      return { Contents: keys.map(Key => ({ Key, LastModified: new Date('2026-01-01') })) };
    }
    if (!(input.Key in stored)) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    return { Body: { transformToString: async () => stored[input.Key] } };
  },
});

const side = (client, publicUrl) => ({ client, bucketName: 'bucket', publicUrl });

test('compare reports identical sides with their counts', async () => {
  const keys = ['italy/a.jpg', 'italy/b.jpg'];
  const lines = [];
  const ok = await compare({
    r2: side(fakeBucket(keys), 'https://pub.r2.dev'),
    s3: side(fakeBucket(keys), 'https://cdn.test'),
    log: (line) => lines.push(line),
  });
  assert.equal(ok, true);
  assert.deepEqual(lines, ['Identical (1 albums, 2 photos)']);
});

test('compare fails and prints the differences', async () => {
  const keys = ['italy/a.jpg'];
  const lines = [];
  const ok = await compare({
    r2: side(fakeBucket(keys, { 'favorites.json': '["italy/a.jpg"]' }), 'https://pub.r2.dev'),
    s3: side(fakeBucket(keys), 'https://cdn.test'),
    log: (line) => lines.push(line),
  });
  assert.equal(ok, false);
  assert.match(lines.join('\n'), /italy\/a\.jpg/);
});

test('compare refuses two empty buckets rather than calling them identical', async () => {
  const empty = side(fakeBucket([]), 'https://cdn.test');
  await assert.rejects(compare({ r2: empty, s3: empty, log: () => {} }), /no albums/);
});
