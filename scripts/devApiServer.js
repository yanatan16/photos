import './env.js';
import { loadFavorites, updateFavorites } from './favoritesStore.js';
import { toggleFavorite, albumSlugFromKey, filenameFromKey } from './favorites.js';
import { loadCovers, updateCovers } from './coversStore.js';
import { assertNotRenaming } from './albumActions.js';
import { deletePhoto } from './deletePhoto.js';
import { publishList, publishedMessage } from './publishList.js';

const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', chunk => { data += chunk; });
  req.on('end', () => resolve(data));
  req.on('error', reject);
});

const sendJson = (res, status, body) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
};

const parseJson = (body) => {
  try {
    return JSON.parse(body || '{}');
  } catch {
    return {};
  }
};

const readKey = async (req) => {
  const { key } = parseJson(await readBody(req));
  return key;
};

// Publishing takes seconds, so the click is answered first. There is no one
// left to tell how it went but the terminal.
const publishInBackground = async () => {
  try {
    console.log(publishedMessage(await publishList()));
  } catch (error) {
    console.error(`Saved, but not live yet: ${error.message}\nRun \`npm run publish\` to try again.`);
  }
};

// Wrap a POST handler that needs a `key`: parses body, 400s on missing key,
// 500s on throw. `handler(key)` returns the JSON response body. Every such
// handler changes what the site shows, so success is followed by a publish.
const postWithKey = (handler) => async (req, res, next) => {
  if (req.method !== 'POST') { next(); return; }
  try {
    const key = await readKey(req);
    if (!key) { sendJson(res, 400, { error: 'Missing key' }); return; }
    sendJson(res, 200, await handler(key));
    publishInBackground();
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
};

export const devApiPlugin = () => ({
  name: 'dev-api-server',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use('/__state', async (req, res, next) => {
      if (req.method !== 'GET') { next(); return; }
      try {
        const [favorites, covers] = await Promise.all([loadFavorites(), loadCovers()]);
        sendJson(res, 200, { favorites, covers });
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
    });

    server.middlewares.use('/__favorites', postWithKey(async (key) => {
      assertNotRenaming(key);
      let action;
      const favorites = await updateFavorites((current) => {
        const toggled = toggleFavorite(current, key);
        action = toggled.action;
        return toggled.favorites;
      });
      return { favorites, action };
    }));

    server.middlewares.use('/__cover', postWithKey(async (key) => {
      assertNotRenaming(key);
      const covers = await updateCovers(current => ({
        ...current,
        [albumSlugFromKey(key)]: filenameFromKey(key),
      }));
      return { covers };
    }));

    server.middlewares.use('/__delete', postWithKey(async (key) => {
      await deletePhoto(key);
      return { deleted: key };
    }));
  },
});
