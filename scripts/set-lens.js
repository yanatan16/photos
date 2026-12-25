import './env.js';
import { updateLensOverrides } from './lensOverridesStore.js';
import { setLensOverride } from './lensOverrides.js';
import { favoriteKey as photoKey } from './favorites.js';
import { assertNotRenaming } from './albumActions.js';
import { publishAfterChange } from './publishList.js';

const run = async () => {
  const [albumSlug, filename, ...lensParts] = process.argv.slice(2);
  const lens = lensParts.join(' ').trim();

  if (!albumSlug || !filename) {
    throw new Error('Usage: npm run set-lens -- <album-slug> <photo-filename> "<lens name>" (omit lens name to clear)');
  }

  assertNotRenaming(albumSlug);

  const key = photoKey(albumSlug, filename);
  let action;
  await updateLensOverrides((current) => {
    const result = setLensOverride(current, key, lens);
    action = result.action;
    return result.overrides;
  });

  if (action === 'unchanged') {
    console.log(`No lens override for ${key}, nothing to clear`);
    return;
  }

  console.log(action === 'set'
    ? `Lens for ${key} set to "${lens}"`
    : `Lens override for ${key} cleared`);
  await publishAfterChange();
};

run().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
