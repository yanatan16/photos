import { extname } from 'path';
import { assertNewSlug, slugFromName } from '../albumNames.js';
import { assertAlbumSlug, logicalPhotoKeys } from '../keys.js';
import { SUPPORTED_EXTENSIONS } from '../upload.js';
import { AdminError } from './errors.js';

// Checks on what the page sends.

export const refuse = (status, message, code) => { throw new AdminError(message, { status, code }); };

const HEIC = new Set(['.heic', '.heif']);

// The longest name a Mac's disk allows.
const MAX_NAME_BYTES = 255;

export const assertFilename = (filename) => {
  if (typeof filename !== 'string' || !filename) refuse(400, 'The file has no name.');
  if (filename.includes('/') || filename.startsWith('.') || /\p{Cc}/u.test(filename)) {
    refuse(400, `"${filename}" cannot be used as a file name: it has a slash, a leading dot or a control character.`);
  }
  if (Buffer.byteLength(filename) > MAX_NAME_BYTES) refuse(400, `The file name "${filename}" is too long.`);

  const extension = extname(filename).toLowerCase();
  if (SUPPORTED_EXTENSIONS.has(extension)) return;
  refuse(415, HEIC.has(extension)
    ? `"${filename}" is a HEIC photo, which cannot be resized here. Export it as a JPEG first.`
    : `"${filename}" is not a supported photo. Use a JPEG, PNG, GIF, WebP or AVIF file.`);
};

// The bucket has folders that are not albums. `data` holds the live album list.
const assertNotReserved = (slugOrKey) => {
  try {
    assertAlbumSlug(slugOrKey);
  } catch (error) {
    refuse(400, error.message);
  }
};

export const assertSlug = (slug) => {
  if (typeof slug !== 'string' || !slug || slug.includes('/') || slug.startsWith('.')) refuse(400, 'That is not an album.');
  assertNotReserved(slug);
};

// Refuses the bucket's root files above all: they hold every album's details.
export const assertPhotoKey = (key) => {
  if (typeof key !== 'string' || key.startsWith('.') || !logicalPhotoKeys([key]).has(key)) {
    refuse(400, 'That is not a photo.');
  }
  assertNotReserved(key);
};

export const assertIds = (ids) => {
  if (!Array.isArray(ids) || ids.length === 0) refuse(400, 'No photos were named.');
};

export const assertName = (name) => {
  if (typeof name !== 'string') refuse(400, 'The album has no name.');
};

// The slug for a new album, which `taken` must not have.
export const newSlug = (name, taken) => {
  const slug = slugFromName(name);
  const check = (existing, status, code) => {
    try {
      assertNewSlug(slug, existing);
    } catch (error) {
      refuse(status, error.message, code);
    }
  };
  check([], 400);
  check(taken, 409, 'exists');
  return slug;
};
