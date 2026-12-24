import { assertAlbumSlug } from './keys.js';

// An album's folder in S3 is its slug, which is also its address on the site.

export const slugFromName = (name) => name
  .normalize('NFKD')
  .replace(/\p{M}/gu, '')
  .toLowerCase()
  // What a Mac or a phone types for an apostrophe.
  .replace(/[‘’]/g, "'")
  .replace(/[^a-z0-9']+/g, '-')
  .replace(/^-+|-+$/g, '');

const yearFromSlug = (slug) => {
  const match = slug.match(/^(\d{4})-/);
  return match ? match[1] : null;
};

const nameFromSlug = (slug) => slug
  .replace(/^\d{4}-/, '')
  .split('-')
  .map(word => word.charAt(0).toUpperCase() + word.slice(1))
  .join(' ');

export const displayName = (slug) => ({ name: nameFromSlug(slug), year: yearFromSlug(slug) });

export const assertNewSlug = (slug, existingSlugs) => {
  if (!slug) throw new Error('An album name needs at least one letter or number.');
  assertAlbumSlug(slug.toLowerCase());

  // Two albums that differ only by case would be told apart by S3 but not by
  // people, nor by a Mac's file system.
  const taken = [...existingSlugs].find(existing => existing.toLowerCase() === slug.toLowerCase());
  if (taken !== undefined) throw new Error(`There is already an album named "${taken}".`);
};
