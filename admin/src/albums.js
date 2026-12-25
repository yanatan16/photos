import { displayName } from '../../scripts/albumNames.js';
import { albumSlugFromKey } from '../../scripts/favorites.js';
import { count } from '../../scripts/format.js';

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

// ── what a delete takes from this Mac ─────────────────────────────────────────

// S3 keeps a deleted file for a while, but a full-size file not uploaded yet may
// be nowhere but in the admin's copy. Null if none of `photos`, or of the
// `interrupted` uploads to the album, is one; `onlyKey` asks about one photo. An
// original queued in the terminal is the owner's own file, which the state does
// not tell apart, hence "that the admin made".
export const unsentCopyWarning = (photos, interrupted, slug, onlyKey = null) => {
  const keys = new Set([
    ...photos.filter(({ waiting }) => waiting).map(({ key }) => key),
    ...interrupted.filter(({ key }) => albumSlugFromKey(key) === slug).map(({ key }) => key),
  ]);
  const number = onlyKey ? Number(keys.has(onlyKey)) : keys.size;
  if (number === 0) return null;
  return number === 1
    ? '1 full-size file has not been uploaded yet. Any copy of it that the admin made is removed from this Mac for good.'
    : `${number} full-size files have not been uploaded yet. Any copies of them that the admin made are removed from this Mac for good.`;
};

// For uploads that never finished. A full size already queued under the same name
// is not discarded with them.
export const discardText = (entries, album) => {
  const slug = albumSlugFromKey(entries[0].key);
  const queued = new Set(album?.photos.filter(({ waiting }) => waiting).map(({ key }) => key));
  const kept = entries.filter(({ key }) => queued.has(key)).length;
  const [copy, them] = entries.length === 1 ? ['copy', 'it'] : ['copies', 'them'];
  const text = `The admin removes its ${copy} from this Mac for good and does not upload ${them} to ${nameOfSlug(slug)}.`;
  return kept === 0
    ? text
    : `${text} The exception: ${count(kept, 'full-size file')} already waiting to upload ${kept === 1 ? 'stays' : 'stay'} waiting.`;
};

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
