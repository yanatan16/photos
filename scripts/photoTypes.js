// Which files can be photos here. The admin's page uses this too, so nothing in it
// may need Node.

const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

// .heic/.heif are absent on purpose: this repo's sharp reads their metadata but
// cannot decode their pixels, and a photo we cannot resize is a photo we cannot
// publish now that only derivatives are uploaded up front.
export const SUPPORTED_EXTENSIONS = new Set(Object.keys(MIME_TYPES));

const HEIC = new Set(['.heic', '.heif']);

// As path.extname has it, in lower case: a name's leading dot starts no extension.
export const extensionOf = (path) => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && name !== '..' ? name.slice(dot).toLowerCase() : '';
};

export const contentTypeFor = (path) => MIME_TYPES[extensionOf(path)] ?? 'application/octet-stream';

// Why a file with this name cannot be added, or null if it can.
export const typeRefusal = (filename) => {
  const extension = extensionOf(filename);
  if (SUPPORTED_EXTENSIONS.has(extension)) return null;
  return HEIC.has(extension)
    ? `"${filename}" is a HEIC photo, which cannot be resized here. Export it as a JPEG first.`
    : `"${filename}" is not a supported photo. Use a JPEG, PNG, GIF, WebP or AVIF file.`;
};

// The same for `number` refused files of the type that `filename` has.
export const skippedText = (filename, number) => {
  const extension = extensionOf(filename);
  const files = extension.length > 1 ? `${extension.slice(1).toUpperCase()} files` : 'files with no type';
  const advice = HEIC.has(extension)
    ? 'They cannot be resized here. Export them as JPEGs first.'
    : 'Use JPEG, PNG, GIF, WebP or AVIF files.';
  return `${number} ${files} were skipped. ${advice}`;
};
