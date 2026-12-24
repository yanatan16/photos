import { mkdirSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { fileURLToPath } from 'url';
import { publishList, loadLiveAlbumList, assertHasAlbums } from './publishList.js';

const LOCAL_PATH = fileURLToPath(new URL('../src/data/photos.json', import.meta.url));

// The blog's local `rake photos` reads this file, so it can be written without
// touching the live site.
const writeLocal = async () => {
  const list = await loadLiveAlbumList();
  assertHasAlbums(list);

  mkdirSync(dirname(LOCAL_PATH), { recursive: true });
  writeFileSync(LOCAL_PATH, JSON.stringify(list, null, 2));
  console.log(`Wrote ${list.albums.length} album(s), ${list.favorites.length} favorite(s) to ${LOCAL_PATH}`);
};

const publish = async () => {
  const { albums, favorites } = await publishList();
  console.log(`Published ${albums} album(s), ${favorites} favorite(s).`);
};

try {
  await (process.argv.includes('--local') ? writeLocal() : publish());
} catch (error) {
  console.error(`Failed: ${error.message}`);
  process.exitCode = 1;
}
