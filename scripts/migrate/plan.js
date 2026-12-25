import { FAVORITES_KEY } from '../favoritesStore.js';
import { COVERS_KEY } from '../coversStore.js';
import { LENS_OVERRIDES_KEY } from '../lensOverridesStore.js';
import { EXIF_CACHE_KEY } from '../exifStore.js';

const LIVE_HOST = 'photos.joneisen.me';
const MOVED = 'The move to AWS finished on 2026-12-24. S3 is the newer side, so there is nothing left to copy from R2.';

const hostOf = (url) => {
  try {
    // A trailing dot names the same host.
    return new URL(url).hostname.replace(/\.$/, '');
  } catch {
    return '';
  }
};

// The live site is on AWS, so S3 is the newer side, and copying from R2 would
// destroy what has changed since. Cutover pointed PHOTOS_PUBLIC_URL at the live
// host, so that is the sign; without a readable value there is no telling. The
// messages do not say which value would pass: with it, the copy would run.
export const assertBeforeCutover = (publicUrl) => {
  const host = hostOf(publicUrl);
  if (!host) {
    throw new Error(`Refusing to copy: PHOTOS_PUBLIC_URL is missing or not a URL. ${MOVED}`);
  }
  if (host === LIVE_HOST) {
    throw new Error(`Refusing to copy: the site has already moved to AWS, and copying from R2 again would overwrite newer favorites, covers and photos. ${MOVED}`);
  }
};

// These are edited in place, often without changing size.
const ALWAYS_COPY = new Set([FAVORITES_KEY, COVERS_KEY, LENS_OVERRIDES_KEY, EXIF_CACHE_KEY]);

// The published album list exists only in S3: it is never copied over, compared
// or deleted.
const isS3Owned = (key) => key === 'albums.json' || key.startsWith('data/');

const byKey = (objects) => new Map(
  objects.filter(({ Key }) => !isS3Owned(Key)).map(object => [object.Key, object]),
);

// What still differs between two listings. All empty means every key and size
// matches. `reserved` is what the source has under names only S3 may use: it is
// not copied, so it must not pass unnoticed.
export const compareListings = (source, dest) => {
  const sources = byKey(source);
  const dests = byKey(dest);

  return {
    missing: [...sources.keys()].filter(key => !dests.has(key)),
    differing: [...sources.values()]
      .filter(({ Key, Size }) => dests.has(Key) && dests.get(Key).Size !== Size)
      .map(({ Key }) => Key),
    extra: [...dests.keys()].filter(key => !sources.has(key)),
    reserved: source.map(({ Key }) => Key).filter(isS3Owned),
  };
};

// Source keys replaced or removed between two listings of it. Sizes alone would
// miss a photo replaced by one of the same size after it was copied.
export const changedKeys = (before, after) => {
  const now = byKey(after);

  return [...byKey(before).values()].filter(({ Key, ETag, LastModified }) => {
    const current = now.get(Key);
    return !current || current.ETag !== ETag || Number(current.LastModified) !== Number(LastModified);
  }).map(({ Key }) => Key);
};

export const planCopy = (source, dest) => {
  const dests = byKey(dest);

  const copy = [...byKey(source).values()].filter(({ Key, Size, LastModified }) => {
    const copied = dests.get(Key);
    // A copy is always newer than what it was made from, so a newer source was
    // replaced since, possibly by a file of the same size.
    return ALWAYS_COPY.has(Key) || !copied || copied.Size !== Size || LastModified > copied.LastModified;
  });

  return { copy, extra: compareListings(source, dest).extra };
};
