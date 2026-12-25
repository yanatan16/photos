import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { createExclusive, createFileLock } from './fileLock.js';
import { fromStoredPath, toStoredPath } from './storedPaths.js';

// ── location ──────────────────────────────────────────────────────────────────

export const PENDING_PATH = fileURLToPath(new URL('../.pending-originals.json', import.meta.url));

// ── pure operations ───────────────────────────────────────────────────────────

export const addPending = (entries, entry) =>
  [...entries.filter(pending => pending.key !== entry.key), entry];

export const removePending = (entries, key) =>
  entries.filter(pending => pending.key !== key);

// A pending entry is "under" a key if it matches exactly (a single-file key)
// or falls beneath it as an album prefix — used to flag entries left stale by
// an S3 operation that changed or removed that key without touching the queue.
export const pendingEntriesUnder = (entries, key) =>
  entries.filter(pending => pending.key === key || pending.key.startsWith(`${key}/`));

export const parsePending = (text) => {
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('not a list');
  return parsed;
};

// ── queue ─────────────────────────────────────────────────────────────────────

// `root` is the folder that stored paths are relative to: the project, where the
// queue itself is.
export const createPendingQueue = ({
  path = PENDING_PATH,
  root = dirname(resolve(path)),
  write = writeFileSync,
  rename = renameSync,
} = {}) => {
  // Only a missing file is an empty queue. A damaged one still lists originals
  // waiting to upload, so reading it as empty would lose them.
  const load = () => {
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    try {
      return parsePending(text).map(entry => ({ ...entry, localPath: fromStoredPath(root, entry.localPath) }));
    } catch (error) {
      throw new Error(`The queue of originals at ${path} is damaged: ${error.message}. Repair it by hand.`);
    }
  };

  // Renamed into place, so that a reader never sees half a file.
  const save = (entries) => {
    const temporary = `${path}.${process.pid}.tmp`;
    const stored = entries.map(entry => ({ ...entry, localPath: toStoredPath(root, entry.localPath) }));
    try {
      write(temporary, JSON.stringify(stored, null, 2));
      rename(temporary, path);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // There may be nothing to remove, and the first error is the one to report.
      }
      throw error;
    }
  };

  // Upload workers and other programs all append to the same file, so the read
  // and the write both happen under its lock.
  const exclusive = createExclusive(createFileLock({
    path: path.replace(/(\.json)?$/, '.lock'),
    pollMs: 50,
  }));
  const update = (change) => exclusive(() => {
    const current = load();
    const next = change(current);
    if (next !== current) save(next);
    return next;
  });

  return {
    load,
    update,
    add: (entry) => update(entries => addPending(entries, entry)),
    remove: (key) => update(entries => removePending(entries, key)),
    // Leaves a newer entry for the same key, queued while this one was uploading.
    // Resolves to the entries that remain, as `update` does.
    removeEntry: (entry) => update(entries => entries.filter(
      pending => pending.key !== entry.key || pending.localPath !== entry.localPath,
    )),
  };
};
