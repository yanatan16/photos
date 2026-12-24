import { execFile } from 'child_process';
import { promisify } from 'util';

// execFile, not exec: arguments are passed as a list to the process rather than
// through a shell, so nothing here can be interpreted as shell syntax.
const execFileAsync = promisify(execFile);

const BLOG_REPO = 'yanatan16/yanatan16.github.io';
const SYNC_WORKFLOW = 'sync-photos.yml';

export const describeGhFailure = (error) => {
  if (error.code === 'ENOENT') {
    return 'gh CLI not found — install it with `brew install gh`, or run the sync from the blog repo\'s Actions tab.';
  }

  const stderr = (error.stderr ?? '').trim();
  if (/not logged in|authentication|auth login/i.test(stderr)) {
    return 'gh is not authenticated — run `gh auth login`.';
  }

  return stderr || error.message;
};

// Asks the blog to re-read albums.json now rather than on its daily schedule.
export const syncBlog = async ({ run = execFileAsync } = {}) => {
  try {
    await run('gh', ['workflow', 'run', SYNC_WORKFLOW, '-R', BLOG_REPO]);
  } catch (error) {
    throw new Error(describeGhFailure(error));
  }
};
