// Fetched when the app opens rather than compiled in, so publishing photos
// needs no rebuild. no-cache makes the browser revalidate its copy each visit.
export const loadPhotos = async (fetchImpl = fetch) => {
  const res = await fetchImpl('/data/photos.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const list = await res.json();
  // Anything else would crash a page further in, past where Retry can help.
  if (!Array.isArray(list?.albums)) throw new Error('No albums in the photo list');

  return { albums: list.albums, favorites: list.favorites ?? [] };
};
