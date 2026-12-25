import { randomUUID } from 'crypto';
import { createWriteStream, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, join, relative, resolve, sep } from 'path';
import { pipeline } from 'stream/promises';
import { fromStoredPath, toStoredPath } from '../storedPaths.js';

// Copies of dropped originals, each in a folder of its own, and the record of
// which are still to be uploaded. A browser does not say where a dropped file
// is, so a copy may outlive its source: it is removed only when neither this
// record nor the queue of originals needs it.
//
// Everything but the copying is synchronous. Only the admin's one process uses
// these files, so no two changes can overlap.

const ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const EMPTY = { drafts: [], uploads: [] };

const parseState = (text) => {
  const state = JSON.parse(text);
  if (!Array.isArray(state?.drafts) || !Array.isArray(state.uploads)) {
    throw new Error('it does not list drafts and uploads');
  }
  if (!state.uploads.every(upload => upload?.id && upload.key && upload.localPath)) {
    throw new Error('an upload is incomplete');
  }
  return state;
};

const withPaths = (state, change) => ({
  ...state,
  uploads: state.uploads.map(upload => ({ ...upload, localPath: change(upload.localPath) })),
});

const without = (uploads, id) => uploads.filter(upload => upload.id !== id);

// The IDs in these paths, whatever folder they are in: after the project moves, a
// path recorded whole still names a copy that must be kept.
const idsIn = (paths) => new Set(paths.flatMap(path => path.split(sep)).filter(part => ID_PATTERN.test(part)));

const pathsOf = (entries) => entries.map(({ localPath }) => localPath);

// `root` is the folder that recorded paths are relative to: the project, where
// the record itself is.
export const createStaging = ({ dir, statePath, root = dirname(resolve(statePath)) }) => {
  const stagedDir = resolve(dir);
  // Folders whose copy has no record yet.
  const writing = new Set();

  // ── the record ──────────────────────────────────────────────────────────────

  // Only a missing file is empty. Reading a damaged one that way would have the
  // sweep remove photos that are still to be uploaded.
  const load = () => {
    let text;
    try {
      text = readFileSync(statePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return EMPTY;
      throw error;
    }
    try {
      return withPaths(parseState(text), path => fromStoredPath(root, path));
    } catch (error) {
      throw new Error(`The admin's record of uploads at ${statePath} is damaged: ${error.message}. Repair it by hand.`);
    }
  };

  // Renamed into place, so that a crash never leaves half a file.
  const save = (state) => {
    const temporary = `${statePath}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(withPaths(state, path => toStoredPath(root, path)), null, 2));
      renameSync(temporary, statePath);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  };

  const update = (change) => {
    const state = load();
    save({ ...state, ...change(state) });
  };

  // ── the folders ─────────────────────────────────────────────────────────────

  // The folder a staged copy is in, or null for any other path.
  const idOf = (path) => {
    const parts = relative(stagedDir, resolve(path)).split(sep);
    return parts.length === 2 && ID_PATTERN.test(parts[0]) ? parts[0] : null;
  };

  const removeFolder = (id) => rmSync(join(stagedDir, id), { recursive: true, force: true });

  const folders = () => {
    try {
      return readdirSync(stagedDir).filter(name => ID_PATTERN.test(name));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };

  // What an unfinished upload still needs.
  const isRecorded = (id) => {
    const { uploads } = load();
    return uploads.some(upload => upload.id === id) || idsIn(pathsOf(uploads)).has(id);
  };

  const isStaged = (path) => idOf(path) !== null;

  // ── copying ─────────────────────────────────────────────────────────────────

  const stage = async ({ key, stream }) => {
    // First, so that a damaged record stops this before a long copy.
    load();

    const id = randomUUID();
    const folder = join(stagedDir, id);
    const partial = join(folder, '.part');
    const localPath = join(folder, key.split('/').at(-1));

    writing.add(id);
    try {
      mkdirSync(folder, { recursive: true });
      await pipeline(stream, createWriteStream(partial));
      const { size } = statSync(partial);
      renameSync(partial, localPath);

      const upload = { id, key, localPath, size };
      // An older copy of the photo is left for the sweep, because it may also be
      // waiting in the queue.
      update(({ uploads }) => ({ uploads: [...uploads.filter(older => older.key !== key), upload] }));
      return upload;
    } catch (error) {
      removeFolder(id);
      throw error;
    } finally {
      writing.delete(id);
    }
  };

  return {
    stage,
    uploads: () => load().uploads,
    // Forgets the upload and keeps the copy, which the queue now needs.
    finish: (id) => update(({ uploads }) => ({ uploads: without(uploads, id) })),
    // Forgets the upload and removes the copy. It may already be queued, if the
    // admin stopped between the two steps.
    discard: (id, queueEntries) => {
      update(({ uploads }) => ({ uploads: without(uploads, id) }));
      if (!idsIn(pathsOf(queueEntries)).has(id)) removeFolder(id);
    },

    drafts: () => load().drafts,
    addDraft: (slug) => update(({ drafts }) => ({ drafts: [...new Set([...drafts, slug])] })),
    removeDraft: (slug) => update(({ drafts }) => ({ drafts: drafts.filter(draft => draft !== slug) })),

    // The copies stay where they are.
    renameAlbum: (from, to) => update(({ drafts, uploads }) => ({
      drafts: [...new Set(drafts.map(draft => (draft === from ? to : draft)))],
      uploads: uploads.map(upload => (upload.key.startsWith(`${from}/`)
        ? { ...upload, key: to + upload.key.slice(from.length) }
        : upload)),
    })),

    // Pass the queue as it is now, read in the same step: an upload leaves the
    // record once it is queued, so a queue read earlier could miss one that has
    // since left the record.
    sweep: (queueEntries) => {
      const { uploads } = load();
      const needed = new Set([
        ...uploads.map(({ id }) => id),
        ...idsIn(pathsOf([...uploads, ...queueEntries])),
        ...writing,
      ]);
      for (const id of folders().filter(name => !needed.has(name))) {
        try {
          removeFolder(id);
        } catch (error) {
          console.warn(`Could not remove ${join(stagedDir, id)}, which is no longer needed: ${error.message}`);
        }
      }
    },

    isStaged,
    // Does nothing while an unfinished upload still needs the copy; the sweep
    // takes it later.
    removeStaged: (path) => {
      if (!isStaged(path)) throw new Error(`${path} is not a staged copy.`);
      const id = idOf(path);
      if (!isRecorded(id) && !writing.has(id)) removeFolder(id);
    },

    // What the copies take up on this disk.
    bytes: () => folders()
      .flatMap(id => readdirSync(join(stagedDir, id)).map(name => statSync(join(stagedDir, id, name)).size))
      .reduce((total, size) => total + size, 0),
  };
};
