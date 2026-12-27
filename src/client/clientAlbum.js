// The same pattern as scripts/clientAlbumFormat.js, which a browser cannot load
// because it uses node:crypto.
const CLIENT_PATH = /^\/client\/([A-Za-z0-9_-]{22})\/?$/;

const MB = 1024 ** 2;

export const albumIdFromPath = (pathname) => pathname.match(CLIENT_PATH)?.[1] ?? null;

export const loadAlbum = async (id, fetchImpl = fetch) => {
  const res = await fetchImpl(`/p/${id}/album.json`, { cache: 'no-store' });
  // CloudFront's answer when the cookie is missing or has expired.
  if (res.status === 403) return { status: 'locked' };
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const album = await res.json();
  if (!Array.isArray(album?.photos)) throw new Error('No photos in the album');
  return { status: 'ready', album };
};

const UNLOCK_OUTCOMES = { 204: 'ok', 403: 'wrong', 429: 'busy' };

export const unlock = async (id, password, fetchImpl = fetch) => {
  const res = await fetchImpl('/api/unlock', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, password }),
  });
  const outcome = UNLOCK_OUTCOMES[res.status];
  if (!outcome) throw new Error(`HTTP ${res.status}`);
  return outcome;
};

export const openAlbum = async (id, password, fetchImpl = fetch) => {
  const outcome = await unlock(id, password, fetchImpl);
  if (outcome !== 'ok') return { status: outcome };

  const result = await loadAlbum(id, fetchImpl);
  // The password was right, so the browser must have dropped the cookie.
  return result.status === 'locked' ? { status: 'cookies' } : result;
};

export const formatSize = (bytes) => {
  const megabytes = Math.max(1, Math.round(bytes / MB));
  return megabytes < 1024 ? `${megabytes} MB` : `${(bytes / MB / 1024).toFixed(1)} GB`;
};

export const readyZip = ({ zip }) =>
  zip?.state === 'ready'
    ? { url: zip.url, filename: zip.url.split('/').pop(), size: zip.size }
    : null;

// Finds out whether an open album is still open. `load` is never run twice at
// once, and `unknown` means that it failed, which is no reason to lock anyone out.
export const createRecheck = (load) => {
  const checkedImages = new Set();
  let current = null;

  const now = () => {
    current ??= load()
      .catch(() => ({ status: 'unknown' }))
      .finally(() => { current = null; });
    return current;
  };

  return {
    now,
    // Once per image: one that is simply broken would otherwise ask forever.
    afterImageError: async (src) => {
      if (checkedImages.has(src)) return;
      checkedImages.add(src);
      await now();
    },
  };
};
