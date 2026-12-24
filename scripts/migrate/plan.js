import { FAVORITES_KEY } from '../favoritesStore.js';
import { COVERS_KEY } from '../coversStore.js';
import { LENS_OVERRIDES_KEY } from '../lensOverridesStore.js';
import { EXIF_CACHE_KEY } from '../exifStore.js';

// These are edited in place, often without changing size.
const ALWAYS_COPY = new Set([FAVORITES_KEY, COVERS_KEY, LENS_OVERRIDES_KEY, EXIF_CACHE_KEY]);

// The published album list exists only in S3: it is never copied over, compared
// or deleted.
const isS3Owned = (key) => key === 'albums.json' || key.startsWith('data/');

const byKey = (objects) => new Map(
  objects.filter(({ Key }) => !isS3Owned(Key)).map(object => [object.Key, object]),
);

// What still differs between two listings. All empty means every key and size
// matches.
export const compareListings = (source, dest) => {
  const sources = byKey(source);
  const dests = byKey(dest);

  return {
    missing: [...sources.keys()].filter(key => !dests.has(key)),
    differing: [...sources.values()]
      .filter(({ Key, Size }) => dests.has(Key) && dests.get(Key).Size !== Size)
      .map(({ Key }) => Key),
    extra: [...dests.keys()].filter(key => !sources.has(key)),
  };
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
