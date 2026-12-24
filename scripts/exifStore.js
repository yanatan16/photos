import { createJsonStore } from './jsonStore.js';

export const EXIF_CACHE_KEY = 'exif-cache.json';

const store = createJsonStore(EXIF_CACHE_KEY, {});

export const loadExifCache = store.load;
export const updateExifCache = store.update;
