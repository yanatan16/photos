import { buildFavorites } from './favorites.js';
import { photoLensFields } from './lensOverrides.js';
import { thumbnailKey, webKey, logicalPhotoKeys } from './keys.js';
import { byDateAscending, byDateDescending } from './dates.js';

const extractYearFromSlug = (slug) => {
  const match = slug.match(/^(\d{4})-/);
  return match ? match[1] : null;
};

const formatAlbumName = (folderName) => {
  return folderName
    .replace(/^\d{4}-/, '')
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
};

const buildPhotoUrl = (publicUrl, key) => {
  return `${publicUrl}/${key}`;
};

export const parseObjects = (objects, publicUrl, exifCache, albumCovers, lensOverrides) => {
  const presentKeys = new Set(objects.map(o => o.Key));
  const modifiedByKey = new Map(objects.map(o => [o.Key, o.LastModified]));

  // Sorted lexicographically here only so that photos taken at the same instant
  // — two cameras, or a burst — keep a stable, reproducible order once the
  // chronological sort below runs.
  const photoKeys = [...logicalPhotoKeys(objects.map(o => o.Key))].sort();

  const albumMap = new Map();

  photoKeys.forEach(key => {
    const [albumSlug, ...filenameParts] = key.split('/');
    const filename = filenameParts.join('/');

    if (!albumMap.has(albumSlug)) {
      albumMap.set(albumSlug, {
        id: albumSlug,
        name: formatAlbumName(albumSlug),
        year: extractYearFromSlug(albumSlug),
        photos: [],
      });
    }

    const thumbKey = thumbnailKey(key);
    const wKey = webKey(key);

    // The original may not be uploaded yet, so fall back through the derivatives
    // rather than assuming it is there.
    const displayKey = presentKeys.has(key) ? key : wKey;
    const thumbnail = buildPhotoUrl(publicUrl, presentKeys.has(thumbKey) ? thumbKey : displayKey);
    const web = buildPhotoUrl(publicUrl, presentKeys.has(wKey) ? wKey : displayKey);

    const modified = modifiedByKey.get(key) ?? modifiedByKey.get(wKey) ?? null;

    const exif = exifCache[key] || {};
    const album = albumMap.get(albumSlug);
    album.photos.push({
      // Stays the original's URL even before that object exists: favorites.json,
      // album-covers.json, and lens-overrides.json are all keyed off it, and
      // PhotoGrid uses it only as identity.
      url: buildPhotoUrl(publicUrl, key),
      thumbnail,
      web,
      filename,
      date: exif.dateTaken || (modified ? modified.toISOString() : null),
      camera: exif.camera || null,
      aperture: exif.aperture || null,
      shutter: exif.shutter || null,
      iso: exif.iso || null,
      ...photoLensFields(exif, lensOverrides[key]),
    });
  });

  return Array.from(albumMap.values())
    .map(album => {
      // Chronological, so an album shot on two cameras reads as one timeline
      // instead of one run per camera. album.photos[0] is the default cover
      // and the album date, so both follow the earliest photo.
      const photos = [...album.photos].sort((a, b) => byDateAscending(a.date, b.date));
      const coverFilename = albumCovers[album.id];
      const coverPhoto = coverFilename
        ? photos.find(p => p.filename === coverFilename) ?? photos[0]
        : photos[0];
      return {
        ...album,
        photos,
        cover: coverPhoto?.thumbnail ?? null,
        firstPhotoDate: photos.length > 0 ? photos[0].date : null,
        cameras: [...new Set(photos.map(p => p.camera).filter(Boolean))],
        lenses: [...new Set(photos.map(p => p.lens).filter(Boolean))],
      };
    })
    .sort((a, b) => byDateDescending(a.firstPhotoDate, b.firstPhotoDate));
};

// The blog (joneisen.me) renders its homepage album covers from this summary,
// published next to the full list as albums.json.
export const albumSummary = (albums) =>
  albums.map(({ id, name, cover, photos }) => ({ id, name, count: photos.length, cover }));

export const buildAlbumList = (objects, publicUrl, { exifCache, albumCovers, favoriteKeys, lensOverrides }) => {
  const albums = parseObjects(objects, publicUrl, exifCache, albumCovers, lensOverrides);
  return { albums, favorites: buildFavorites(albums, favoriteKeys) };
};
