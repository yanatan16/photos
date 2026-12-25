import { isAbsolute, relative, resolve, sep } from 'path';

// A file inside the project is recorded relative to it, so that the record still
// holds after the project folder is moved or renamed. Any other path is kept
// whole. Only the files on disk hold relative paths: programs see whole ones.

const isInside = (fromRoot) =>
  fromRoot !== '' && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);

export const toStoredPath = (root, path) => {
  const fromRoot = relative(root, path);
  return isInside(fromRoot) ? fromRoot : path;
};

export const fromStoredPath = (root, path) => resolve(root, path);
