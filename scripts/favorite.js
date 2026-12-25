import './env.js';
import { updateFavorites } from './favoritesStore.js';
import { toggleFavorite, favoriteKey } from './favorites.js';
import { assertNotRenaming } from './albumActions.js';
import { publishAfterChange } from './publishList.js';

const run = async () => {
  const [albumSlug, filename] = process.argv.slice(2);

  if (!albumSlug || !filename) {
    throw new Error('Usage: npm run favorite -- <album-slug> <photo-filename>');
  }

  assertNotRenaming(albumSlug);

  const key = favoriteKey(albumSlug, filename);
  let action;
  await updateFavorites((current) => {
    const toggled = toggleFavorite(current, key);
    action = toggled.action;
    return toggled.favorites;
  });

  console.log(action === 'added'
    ? `Added ${key} to favorites`
    : `Removed ${key} from favorites`);
  await publishAfterChange();
};

run().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
