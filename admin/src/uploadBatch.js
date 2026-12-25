import { mapWithConcurrency } from '../../scripts/concurrency.js';
import { typeRefusal } from '../../scripts/photoTypes.js';

const FILES_AT_ONCE = 2;

// Every other file would fail in the same way, after being read in full.
const ENDS_BATCH = new Set(['sign-in', 'stopped']);

const SAME_NAME = 'Two or more of these files have the same name. Rename one, then add them again.';

// The files worth sending, and those that are refused without reading them.
const sortOut = (files) => {
  const refused = files
    .map(({ name }) => ({ name, reason: typeRefusal(name) }))
    .filter(({ reason }) => reason);
  const photos = files.filter(({ name }) => !typeRefusal(name));
  const byName = Map.groupBy(photos, ({ name }) => name);
  for (const [name, same] of byName) if (same.length > 1) refused.push({ name, reason: SAME_NAME });
  return { photos: photos.filter(({ name }) => byName.get(name).length === 1), refused };
};

// Copies the files into the admin, then starts one upload of all of them.
//
// `confirmReplace(names)` resolves to whether to replace those photos. It is asked
// about `existingNames` before anything is sent, and once more only if the server
// knows of others. Those declined are not in `refused`. If the upload itself could
// not start, `startError` says why, and the copies wait to be resumed.
export const sendBatch = async ({ files, album, existingNames = new Set(), confirmReplace, api, onProgress }) => {
  const { photos, refused } = sortOut(files);
  const ids = new Map();
  let endedBy = null;
  let done = 0;
  let total = photos.length;

  const report = () => onProgress({ done, total });

  // Resolves to the files that turned out to be in the album already.
  const copy = async (batch, isReplacing) => {
    const existing = [];
    await mapWithConcurrency(batch, FILES_AT_ONCE, async (file) => {
      try {
        if (endedBy) throw endedBy;
        const { id } = await api.stagePhoto({ album, file, replace: isReplacing(file) });
        ids.set(file, id);
      } catch (error) {
        if (error.code === 'exists' && !isReplacing(file)) {
          existing.push(file);
          return;
        }
        if (ENDS_BATCH.has(error.code)) endedBy = error;
        refused.push({ name: file.name, reason: error.message });
      }
      done += 1;
      report();
    });
    // In the order dropped, whichever finished first.
    return batch.filter(file => existing.includes(file));
  };

  // Resolves to whether to replace them, and leaves them out if not.
  const agreeOn = async (existing) => {
    if (existing.length === 0 || await confirmReplace(existing.map(({ name }) => name))) return true;
    total -= existing.length;
    return false;
  };

  const known = photos.filter(({ name }) => existingNames.has(name));
  const isAgreed = await agreeOn(known);
  report();
  const found = await copy(
    isAgreed ? photos : photos.filter(file => !known.includes(file)),
    file => known.includes(file),
  );
  // After an error that ended the batch, only to list these with its reason.
  if (endedBy || await agreeOn(found)) await copy(found, () => true);
  else report();

  const result = { ids: photos.filter(file => ids.has(file)).map(file => ids.get(file)), refused };
  if (result.ids.length === 0 || endedBy) return result;
  try {
    await api.startUpload({ album, ids: result.ids });
    return result;
  } catch (startError) {
    return { ...result, startError };
  }
};
