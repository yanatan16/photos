import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Outside the repo, so that a test can never meet the real lock or queue files.
export const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'photos-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// For code whose locking is not what a test is about.
export const noLock = async () => () => {};
