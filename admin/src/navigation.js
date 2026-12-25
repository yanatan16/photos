import { albumSlugFromHash } from './albums.js';

// The open album is in the address, so that a reload and Back work.

export const openSlug = () => albumSlugFromHash(window.location.hash);

// Goes to `hash` when something that was started on `slug`'s page (null for the
// list) has finished, unless another page has been opened since. `isReplacing` is
// for an address that no longer works, which Back would otherwise lead to.
export const goFrom = (slug, hash, { isReplacing = false } = {}) => {
  if (openSlug() !== slug) return;
  if (isReplacing) window.location.replace(hash);
  else window.location.hash = hash;
};
