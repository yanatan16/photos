import './env.js';
import { updateCovers } from './coversStore.js';
import { assertNotRenaming } from './albumActions.js';
import { publishAfterChange } from './publishList.js';

const run = async () => {
  const [albumSlug, filename] = process.argv.slice(2);

  if (!albumSlug || !filename) {
    throw new Error('Usage: node scripts/set-cover.js <album-slug> <photo-filename>');
  }

  assertNotRenaming(albumSlug);

  let previous;
  await updateCovers((covers) => {
    previous = covers[albumSlug];
    return { ...covers, [albumSlug]: filename };
  });

  if (previous) {
    console.log(`Cover for "${albumSlug}" updated: "${previous}" → "${filename}"`);
  } else {
    console.log(`Cover for "${albumSlug}" set to "${filename}"`);
  }
  await publishAfterChange();
};

run().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
