import { mapWithConcurrency } from '../../scripts/concurrency.js';

const FILES_AT_ONCE = 2;

// Every other file would fail in the same way, after being read in full.
const ENDS_BATCH = new Set(['sign-in', 'stopped']);

const splitRepeated = (files) => {
  const byName = Map.groupBy(files, ({ name }) => name);
  return {
    single: files.filter(({ name }) => byName.get(name).length === 1),
    repeated: [...byName].filter(([, same]) => same.length > 1).map(([name]) => name),
  };
};

// Copies the files into the admin, then starts one upload of all of them.
//
// `confirmReplace(names)` is asked once, about every name already in the album,
// and resolves to whether to replace them. Those declined are not in `refused`.
// If the upload itself could not start, `startError` says why, and the copies wait
// to be resumed.
export const sendBatch = async ({ files, album, confirmReplace, api, onProgress }) => {
  const { single, repeated } = splitRepeated(files);
  const refused = repeated.map(name => ({
    name, reason: 'Two or more of these files have the same name. Rename one, then add them again.',
  }));
  const ids = new Map();
  let endedBy = null;

  const report = () => onProgress({ done: ids.size + refused.length, total: single.length + repeated.length });

  const copy = async (batch, replace) => {
    const existing = [];
    await mapWithConcurrency(batch, FILES_AT_ONCE, async (file) => {
      const refuse = (error) => refused.push({ name: file.name, reason: error.message });
      if (endedBy) {
        refuse(endedBy);
        return;
      }
      try {
        const { id } = await api.stagePhoto({ album, file, replace });
        ids.set(file, id);
      } catch (error) {
        if (error.code === 'exists' && !replace) {
          existing.push(file);
          return;
        }
        if (ENDS_BATCH.has(error.code)) endedBy = error;
        refuse(error);
      }
      report();
    });
    // In the order dropped, whichever finished first.
    return batch.filter(file => existing.includes(file));
  };

  report();
  const existing = await copy(single, false);
  if (existing.length > 0 && (endedBy || await confirmReplace(existing.map(({ name }) => name)))) {
    await copy(existing, true);
  }

  const result = { ids: single.filter(file => ids.has(file)).map(file => ids.get(file)), refused };
  if (result.ids.length === 0 || endedBy) return result;
  try {
    await api.startUpload({ album, ids: result.ids });
    return result;
  } catch (startError) {
    return { ...result, startError };
  }
};
