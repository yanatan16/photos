import { displayName } from '../../scripts/albumNames.js';
import { albumSlugFromKey } from '../../scripts/favorites.js';

export const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;

export const albumStatus = ({ draft, waiting, missingOriginals }) => {
  if (draft) return 'not uploaded yet';
  return [
    waiting > 0 && `${waiting} waiting`,
    missingOriginals > 0 && `${missingOriginals} missing full size`,
  ].filter(Boolean).join(', ') || 'ready';
};

// As it is typed: the server reads the year from the front of the name.
export const fullName = ({ name, year }) => [year, name].filter(Boolean).join(' ');

export const nameOfSlug = (slug) => fullName(displayName(slug));

// ── edits not saved yet ───────────────────────────────────────────────────────

const withPhoto = (album, key, change) => ({
  ...album, photos: album.photos.map(photo => (photo.key === key ? change(photo) : photo)),
});

const EDITS = {
  favorite: (album, photo, { value }) => withPhoto(album, photo.key, () => ({ ...photo, favorite: value })),
  cover: (album, photo) => ({
    ...album,
    cover: photo.thumbnail,
    photos: album.photos.map((other) => {
      const isCover = other === photo;
      return other.isCover === isCover ? other : { ...other, isCover };
    }),
  }),
  delete: (album, photo) => ({
    ...album,
    count: album.count - 1,
    waiting: album.waiting - (photo.waiting ? 1 : 0),
    missingOriginals: album.missingOriginals - (!photo.hasOriginal && !photo.waiting ? 1 : 0),
    photos: album.photos.filter(other => other !== photo),
  }),
};

// The albums as they will be once `edits` ({ type, key, value }) are saved. What an
// edit does not touch stays the same object, so that it is not drawn again.
export const applyEdits = (albums, edits) => edits.reduce((current, edit) => current?.map((album) => {
  const photo = album.id === albumSlugFromKey(edit.key) && album.photos.find(({ key }) => key === edit.key);
  return photo ? EDITS[edit.type](album, photo, edit) : album;
}) ?? null, albums);

// ── addresses ─────────────────────────────────────────────────────────────────

// Names are not encoded in the album list. A new `version` makes the browser ask
// again for a photo that has been replaced.
export const imageUrl = (url, version) => {
  const [, host = '', path] = url.match(/^(https?:\/\/[^/]+)?(.*)$/s);
  const encoded = host + path.split('/').map(encodeURIComponent).join('/');
  return version ? `${encoded}?v=${encodeURIComponent(version)}` : encoded;
};

const ALBUM_HASH = '#/album/';

export const HOME_HASH = '#/';

export const albumHash = (slug) => ALBUM_HASH + encodeURIComponent(slug);

export const albumSlugFromHash = (hash) => {
  if (!hash.startsWith(ALBUM_HASH)) return null;
  try {
    return decodeURIComponent(hash.slice(ALBUM_HASH.length)) || null;
  } catch {
    return null;
  }
};
