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

// One limit for every request made through it, counted from now.
export const fetchWithin = (ms, fetchImpl = fetch) => {
  const signal = AbortSignal.timeout(ms);
  return (url, options) => fetchImpl(url, { ...options, signal });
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

export const downloadablePhoto = ({ photos }, url) =>
  photos.find(photo => photo.url === url && photo.fullSize !== null) ?? null;

// What to download once a recheck has answered. `find` looks in the refreshed
// album; a failed check says nothing, so the file on the page is still the best guess.
export const fileAfterRecheck = ({ status, album }, shownFile, find) => {
  if (status === 'locked') return null;
  return status === 'ready' ? find(album) : shownFile;
};

// Finds out whether an open album is still open. `load` is never run twice at
// once, and `unknown` means that it failed, which is no reason to lock anyone out.
export const createRecheck = (load) => {
  const checkedImages = new Set();
  let current = null;

  const now = () => {
    current ??= load()
      .catch(() => ({ status: 'unknown' }))
      .then(result => {
        // Locked is final, as the gallery opens again with a new recheck. Images
        // still loading would otherwise go on asking behind the password form.
        if (result.status !== 'locked') current = null;
        return result;
      });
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
