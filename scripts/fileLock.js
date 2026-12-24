import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'fs';

// An empty lock file is one whose owner has not written its ID yet, which takes
// no time at all. One this old was left by a process that died in between.
const UNREADABLE_STALE_MS = 10_000;

const isRunning = (pid) => {
  try {
    // Signal 0 sends nothing; it only checks that the process exists.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but belongs to someone else.
    return error.code === 'EPERM';
  }
};

const ignoreMissing = (operation) => {
  try {
    return operation();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
};

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Creates a file holding this process's ID. False if the file is already there.
const createOwn = (path, write) => {
  let file;
  try {
    file = openSync(path, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
  // The file is ours from here. Left empty, as by a full disk, it would hold up
  // every later edit, and nothing else ever removes a takeover file.
  try {
    try {
      write(file, String(process.pid));
    } finally {
      closeSync(file);
    }
  } catch (error) {
    unlinkSync(path);
    throw error;
  }
  return true;
};

// Keeps two programs from doing the same thing at once. With a `timeoutMs` of 0
// it refuses at once rather than wait for a live holder.
export const createFileLock = ({
  path,
  timeoutMs = 60_000,
  pollMs = 500,
  isAlive = isRunning,
  write = writeSync,
}) => async () => {
  const deadline = Date.now() + timeoutMs;
  const takeover = `${path}.takeover`;
  const readHolder = () => ignoreMissing(() => readFileSync(path, 'utf8'));
  const remove = () => ignoreMissing(() => unlinkSync(path));

  const isStale = () => {
    const holder = readHolder();
    if (holder === null) return false;

    const pid = Number(holder);
    if (pid > 0) return !isAlive(pid);

    const stats = ignoreMissing(() => statSync(path));
    return stats !== null && Date.now() - stats.mtimeMs > UNREADABLE_STALE_MS;
  };

  // Two processes can both see a dead lock, and the slower one must not delete
  // the lock the faster one has just taken. So only the owner of a second file
  // may remove a dead lock, and it looks again once it owns that file. Nothing
  // else can replace the lock between that look and the removal.
  const removeIfStale = () => {
    if (!createOwn(takeover, write)) return false;
    try {
      if (isStale()) remove();
      return true;
    } finally {
      unlinkSync(takeover);
    }
  };

  for (;;) {
    if (createOwn(path, write)) {
      return () => {
        if (readHolder() === String(process.pid)) remove();
      };
    }

    const holder = readHolder();
    // Released between the two calls.
    if (holder === null) continue;

    if (isStale() && removeIfStale()) continue;

    if (Date.now() >= deadline) {
      // A takeover file outlasts its owner only if that died mid-takeover. It is
      // not removed automatically, which would bring back the race above.
      throw Object.assign(
        new Error(`Another program (process ${holder || 'unknown'}) still holds the lock. `
          + `If none is running, delete ${path} and, if it is there, ${takeover}`),
        { code: 'ELOCKED' },
      );
    }
    await delay(pollMs);
  }
};

// Runs each function while holding `lock`. Callers in this process queue here,
// rather than all polling the lock file.
export const createExclusive = (lock) => {
  let pending = Promise.resolve();

  return (fn) => {
    const result = pending.then(async () => {
      const release = await lock();
      try {
        return await fn();
      } finally {
        release();
      }
    });
    // A rejected `pending` would fail every later caller with the same error.
    pending = result.catch(() => {});
    return result;
  };
};
