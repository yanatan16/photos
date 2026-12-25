import { AdminError } from './errors.js';

// ── who is using which album ──────────────────────────────────────────────────

const overlap = (a, b) => [...a].some(value => b.has(value));

const conflicts = (a, b) => overlap(a.albums, b.albums) && (
  [a.kind, b.kind].includes('album')
  || (a.kind === 'job' && b.kind === 'delete')
  || (a.kind === 'delete' && b.kind === 'job')
  || overlap(a.keys, b.keys)
);

const BUSY = {
  album: 'This album is being renamed or deleted.',
  job: 'Photos in this album are being uploaded.',
  stage: 'Photos are still being copied in.',
};

// Notes what is under way, so that something it would clash with is refused:
//
// - `album`, a change to a whole album, clashes with anything in that album
// - `delete`, of one photo, clashes with a `job` in its album
// - anything clashes with another that names one of the same photo keys
//
// A job names the photos it is uploading, but one that uploads originals does
// not: a newer version of a photo may be added meanwhile.
export const createHolds = () => {
  const held = new Set();

  const hold = ({ kind, albums, keys = [] }) => {
    const wanted = { kind, albums: new Set(albums), keys: new Set(keys) };
    const other = [...held].find(existing => conflicts(existing, wanted));
    if (other) {
      throw new AdminError(`${BUSY[other.kind] ?? 'This photo is already being changed.'} Try again when that is done.`, {
        status: 409, code: 'busy',
      });
    }
    held.add(wanted);
    return () => { held.delete(wanted); };
  };

  return {
    hold,
    during: async (options, work) => {
      const release = hold(options);
      try {
        return await work();
      } finally {
        release();
      }
    },
    isAnyWholeAlbumHeld: () => [...held].some(({ kind }) => kind === 'album'),
    isWholeAlbumHeld: (album) => [...held].some(({ kind, albums }) => kind === 'album' && albums.has(album)),
  };
};

// ── one lock for several uses ─────────────────────────────────────────────────

// Lets what runs in this process hold `lock` together. It is freed when the last
// of them lets go, so another program stays out until then.
export const shareLock = (lock) => {
  let holders = 0;
  let taken = null;

  return async () => {
    holders += 1;
    taken ??= lock();
    const own = taken;

    let free;
    try {
      free = await own;
    } catch (error) {
      holders -= 1;
      if (taken === own) taken = null;
      throw error;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      holders -= 1;
      if (holders > 0) return;
      taken = null;
      free();
    };
  };
};
