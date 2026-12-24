import { byDateDescending } from './dates.js';

export const favoriteKey = (albumSlug, filename) => `${albumSlug}/${filename}`;

export const albumSlugFromKey = (key) => key.split('/')[0];

export const filenameFromKey = (key) => key.split('/').slice(1).join('/');

// Only whole escapes are decoded: names are not encoded in the album list, so
// one with a bare % reaches here as it is, and decoding it would throw.
const decodePath = (path) => path.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
  try {
    return decodeURIComponent(escapes);
  } catch {
    return escapes;
  }
});

// The key as S3 and favorites.json have it, with a space as a space.
export const favoriteKeyFromUrl = (url) => decodePath(new URL(url).pathname).replace(/^\/+/, '');

export const toggleFavorite = (favorites, key) => {
  if (favorites.includes(key)) {
    return { favorites: favorites.filter(k => k !== key), action: 'removed' };
  }
  return { favorites: [...favorites, key], action: 'added' };
};

export const buildFavorites = (albums, favoriteKeys) => {
  const favoriteSet = new Set(favoriteKeys);
  return albums
    .flatMap(album =>
      album.photos.map(photo => ({ photo, key: favoriteKey(album.id, photo.filename) }))
    )
    .filter(({ key }) => favoriteSet.has(key))
    .map(({ photo }) => photo)
    .sort((a, b) => byDateDescending(a.date, b.date));
};
